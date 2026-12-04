// Private EKS clusters: reach the Kubernetes API through an AWS Systems Manager (SSM) port-forwarding
// session to a small instance inside the cluster's VPC.
//
//   EKS Lens ──SSM (HTTPS, outbound only)──▶ instance tagged eks-lens-tunnel=true ──▶ private API endpoint :443
//
// Authentication is unchanged: same role, same EKS token, same access entry. Only the network route
// differs. The Kubernetes client connects to 127.0.0.1:<port> and checks the TLS certificate against the
// real endpoint name, so certificate verification stays on.
//
// Needs AWS's session-manager-plugin on the machine running EKS Lens
// (Mac: brew install --cask session-manager-plugin; the Docker image includes it).
import { spawn } from 'node:child_process';
import net from 'node:net';
import { SSMClient, StartSessionCommand, TerminateSessionCommand } from '@aws-sdk/client-ssm';
import { EC2Client, DescribeInstancesCommand } from '@aws-sdk/client-ec2';

export const TUNNEL_TAG = 'eks-lens-tunnel';
const DOC = 'AWS-StartPortForwardingSessionToRemoteHost';
const IDLE_MS = 15 * 60_000;
const START_TIMEOUT_MS = 25_000;
const PLUGIN = process.env.SSM_PLUGIN_PATH || 'session-manager-plugin';

export const NETWORK_MODES = ['auto', 'public', 'ssm'];

/** Which route a cluster uses: the per-cluster setting, or (auto) SSM when the endpoint has no public access. */
export function routeFor(cluster, account) {
  const mode = account?.network?.[cluster.name] || 'auto';
  if (mode === 'public' || mode === 'ssm') return mode;
  return cluster.publicAccess === false ? 'ssm' : 'public';
}

const tunnels = new Map(); // key -> { port, proc, sessionId, instanceId, ready, lastUsed, closed }
const instanceCache = new Map(); // `${accountId}|${region}|${vpcId}` -> { at, id }

class TunnelError extends Error {
  constructor(msg) { super(msg); this.status = 502; this.tunnel = true; }
}

async function findInstance(credentials, cluster, accountKey) {
  const ck = `${accountKey}|${cluster.region}|${cluster.vpcId}`;
  const hit = instanceCache.get(ck);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.id;
  const ec2 = new EC2Client({ credentials, region: cluster.region });
  let r;
  try {
    r = await ec2.send(new DescribeInstancesCommand({ Filters: [
      { Name: `tag:${TUNNEL_TAG}`, Values: ['true'] },
      { Name: 'vpc-id', Values: [cluster.vpcId] },
      { Name: 'instance-state-name', Values: ['running'] },
    ] }));
  } catch (e) {
    throw new TunnelError(`Private cluster: could not look for a tunnel instance (${e.name || e.message}). The role needs ec2:DescribeInstances; update the EKS Lens stack with the latest template.`);
  }
  const id = (r.Reservations || []).flatMap((x) => x.Instances || []).map((i) => i.InstanceId)[0];
  if (!id) throw new TunnelError(`Private cluster: no running instance tagged ${TUNNEL_TAG}=true in ${cluster.vpcId} (${cluster.region}). Create one with the "EKS Lens SSM tunnel" template.`);
  instanceCache.set(ck, { at: Date.now(), id });
  return id;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const canConnect = (port) => new Promise((resolve) => {
  const sock = net.connect({ host: '127.0.0.1', port });
  sock.once('connect', () => { sock.destroy(); resolve(true); });
  sock.once('error', () => resolve(false));
});

async function open(key, cluster, credentials, accountKey) {
  const instanceId = await findInstance(credentials, cluster, accountKey);
  const host = new URL(cluster.endpoint).hostname;
  const port = await freePort();
  const ssm = new SSMClient({ credentials, region: cluster.region });
  const params = { Target: instanceId, DocumentName: DOC, Parameters: { host: [host], portNumber: ['443'], localPortNumber: [String(port)] } };
  let session;
  try {
    session = await ssm.send(new StartSessionCommand(params));
  } catch (e) {
    throw new TunnelError(`Private cluster: could not start an SSM session on ${instanceId} (${e.name}: ${e.message}). The role needs ssm:StartSession on instances tagged ${TUNNEL_TAG}=true; update the EKS Lens stack with the latest template.`);
  }
  const t = { port, instanceId, sessionId: session.SessionId, lastUsed: Date.now(), closed: false, region: cluster.region, credentials };
  // Same arguments the AWS CLI passes to the plugin ("aws ssm start-session").
  const proc = spawn(PLUGIN, [
    JSON.stringify({ SessionId: session.SessionId, TokenValue: session.TokenValue, StreamUrl: session.StreamUrl }),
    cluster.region, 'StartSession', '', JSON.stringify(params), `https://ssm.${cluster.region}.amazonaws.com`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.proc = proc;
  let output = '';
  proc.stdout.on('data', (d) => { output += d; });
  proc.stderr.on('data', (d) => { output += d; });
  const finish = () => { t.closed = true; if (tunnels.get(key) === t) tunnels.delete(key); };
  proc.on('exit', finish);
  t.ready = new Promise((resolve, reject) => {
    proc.once('error', (e) => {
      finish();
      reject(new TunnelError(e.code === 'ENOENT'
        ? 'Private cluster: the AWS Session Manager plugin is not installed on the EKS Lens server. Mac: brew install --cask session-manager-plugin, then restart EKS Lens.'
        : `Private cluster: SSM plugin failed to start (${e.message}).`));
    });
    proc.once('exit', (code) => reject(new TunnelError(`Private cluster: SSM tunnel closed (exit ${code}). ${output.trim().split('\n').slice(-2).join(' ')}`.trim())));
    const started = Date.now();
    (async function wait() {
      while (!t.closed && Date.now() - started < START_TIMEOUT_MS) {
        if (/Waiting for connections/i.test(output) || await canConnect(port)) return resolve();
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!t.closed) { close(t); reject(new TunnelError(`Private cluster: SSM tunnel to ${instanceId} did not open within ${START_TIMEOUT_MS / 1000}s. Check that the instance is online in Systems Manager (Fleet Manager) and can reach the cluster endpoint on port 443.`)); }
    }());
  });
  tunnels.set(key, t);
  try { await t.ready; } catch (e) { tunnels.delete(key); close(t); throw e; }
  return t;
}

function close(t) {
  if (t.closed && !t.proc) return;
  t.closed = true;
  try { t.proc?.kill(); } catch { /* already gone */ }
  if (t.sessionId) new SSMClient({ credentials: t.credentials, region: t.region }).send(new TerminateSessionCommand({ SessionId: t.sessionId })).catch(() => {});
}

/**
 * Local address for a private cluster's API, opening (or reusing) the SSM tunnel.
 * key: one tunnel per account+cluster, so each user's own role opens their own session.
 */
export async function tunnelFor(cluster, account, credentials) {
  if (!cluster.endpoint) throw new TunnelError('Cluster has no API endpoint yet.');
  if (!cluster.vpcId) throw new TunnelError('Private cluster: VPC unknown. Refresh the account.');
  const key = `${account.id}|${cluster.arn || cluster.id}`;
  let t = tunnels.get(key);
  if (t && !t.closed) { await t.ready; t.lastUsed = Date.now(); return { server: `https://127.0.0.1:${t.port}`, instanceId: t.instanceId }; }
  t = await open(key, cluster, credentials, account.id);
  return { server: `https://127.0.0.1:${t.port}`, instanceId: t.instanceId };
}

export function tunnelStatus() {
  return [...tunnels.entries()].map(([k, t]) => ({ key: k, port: t.port, instanceId: t.instanceId, idleSeconds: Math.round((Date.now() - t.lastUsed) / 1000) }));
}

export function closeTunnels(prefix = '') {
  for (const [k, t] of tunnels) if (k.startsWith(prefix)) { close(t); tunnels.delete(k); }
}

setInterval(() => {
  for (const [k, t] of tunnels) if (Date.now() - t.lastUsed > IDLE_MS) { close(t); tunnels.delete(k); }
}, 60_000).unref();
for (const sig of ['exit', 'SIGINT', 'SIGTERM']) process.once(sig, () => { closeTunnels(); if (sig !== 'exit') process.exit(0); });
