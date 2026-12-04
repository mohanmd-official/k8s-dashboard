import express from 'express';
import compression from 'compression';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as k8s from '@kubernetes/client-node';
import { loadConfig } from './config.js';
import { initDb, db, getSetting, setSetting } from './db.js';
import { encrypt, decrypt } from './crypto.js';
import * as Auth from './auth.js';
import {
  setFileAccounts, listAccounts, getAccountById, publicAccount, validateInput, saveAccount, deleteAccount, draftAccount,
  isHosted, allowedAuthTypes,
} from './accounts.js';
import { discoverClusters, whoAmI, forgetAccount, resolveRegions, hubIdentity, setHubConfig, tryHubConfig } from './aws.js';
import { collectInventory, kubeConfigFor, clearKubeClients } from './kube.js';
import { routeFor, closeTunnels, tunnelStatus } from './tunnel.js';
import { KINDS, listResources, readResource, applyManifests, deleteResource, workloadAction, usageIndex } from './resources.js';
import * as SM from './secretsmanager.js';
import { analyze } from '../public/js/shared/model.js';
import { DEMO_CLUSTERS, demoInventory } from '../public/js/shared/mock.js';
import { demoResources, demoReadObject, DEMO_SM, demoSmValue } from '../public/js/shared/mock-extra.js';
import { handleLogs, handleExec, handleKubectl } from './stream.js';
import { audit, canExec, canWrite, canReveal } from './audit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig();
await initDb();
try {
  const saved = await getSetting('hub_keys');
  if (saved) { const h = JSON.parse(decrypt(saved)); setHubConfig(h); console.log(`[aws] server identity saved in the app${h.roleArn ? `: hub role ${h.roleArn}` : ''}`); }
} catch (e) { console.warn('[aws] saved server identity could not be read:', e.message); }
setFileAccounts(cfg.accounts);
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1'; // local by default; the container sets 0.0.0.0
const FLEET_MAX_AGE = Number(process.env.FLEET_REFRESH_SECONDS || 300) * 1000;
const ACCESS_CHECK_MS = 10 * 60_000;

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression());
app.use(express.json({ limit: '2mb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.static(path.join(__dirname, '../public'), { extensions: ['html'] }));
app.get('/healthz', (_req, res) => res.send('ok'));

const err = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch((e) => {
  if (/^(ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN)$/.test(e.code || '')) return res.status(502).json({ error: `Could not reach ${e.hostname || 'AWS'} (${e.code}). Check the network path from the EKS Lens server.` });
  if (e.name === 'CredentialsProviderError' || /expired|ExpiredToken/i.test(e.name || '')) return res.status(424).json({ error: `${e.message} If this account uses an SSO profile, run: aws sso login --profile <name>` });
  const status = e.status || e.statusCode || e.$metadata?.httpStatusCode || (typeof e.code === 'number' ? e.code : 500);
  if (status >= 500) console.error(e);
  // 401 is reserved for "not signed in to EKS Lens"; AWS/Kubernetes auth failures become 403.
  const s = typeof status === 'number' && status >= 400 && status < 600 ? (status === 401 && !req.path.startsWith('/api/auth/') && !req.originalUrl.startsWith('/api/auth/') ? 403 : status) : 500;
  res.status(s).json({ error: e.body?.message || e.message });
});

// ---------------------------------------------------------------- CSRF: same-origin check for changes
function sameOrigin(req) {
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) return true; // non-browser clients (curl) send none; browsers always do on POST
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !sameOrigin(req)) return res.status(403).json({ error: 'Cross-site request blocked.' });
  next();
});

// ---------------------------------------------------------------- authentication
const meta = (req) => ({ ip: req.ip, ua: req.headers['user-agent'] });

app.get('/api/auth/state', wrap(async (req, res) => {
  const user = await Auth.userFromToken(Auth.readCookie(req));
  res.json({ user, firstRun: (await Auth.userCount()) === 0, signupMode: Auth.signupMode(), hosted: isHosted(), demo: cfg.demo });
}));
app.post('/api/auth/signup', wrap(async (req, res) => {
  const { user, first } = await Auth.signup(req.body || {});
  audit({ event: 'user.signup', user, status: user.status, first });
  if (user.status !== 'active') return res.json({ pending: true, message: 'Account created. An administrator needs to approve it before you can sign in.' });
  const { token } = await Auth.login({ email: req.body.email, password: req.body.password }, meta(req));
  res.setHeader('Set-Cookie', Auth.cookieHeader(token, req));
  res.json({ user, first });
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const { token, user } = await Auth.login(req.body || {}, meta(req)).catch((e) => { audit({ event: 'user.login_failed', user: String(req.body?.email || ''), ip: req.ip }); throw e; });
  res.setHeader('Set-Cookie', Auth.cookieHeader(token, req));
  audit({ event: 'user.login', user, ip: req.ip });
  res.json({ user });
}));
app.post('/api/auth/logout', wrap(async (req, res) => {
  await Auth.logout(Auth.readCookie(req));
  res.setHeader('Set-Cookie', Auth.cookieHeader('', req, true));
  res.json({ ok: true });
}));

// Everything else under /api needs a signed-in user.
app.use('/api', wrap(async (req, res, next) => {
  const user = await Auth.userFromToken(Auth.readCookie(req));
  if (!user) return res.status(401).json({ error: 'Please sign in.', signIn: '/login' });
  req.user = user;
  next();
}));
const needWrite = (req) => { if (!canWrite(cfg, req.user)) throw err(403, 'Changes are disabled for your user (READ_ONLY, WRITE_ENABLED=false or WRITE_ALLOWED_USERS).'); };
const needReveal = (req) => { if (!canReveal(cfg, req.user)) throw err(403, 'Showing secret values is disabled for your user (REVEAL_SECRETS / REVEAL_ALLOWED_USERS).'); };
const needAdmin = (req) => { if (req.user.role !== 'admin') throw err(403, 'Administrators only.'); };

// ---------------------------------------------------------------- clusters per account (shared cache), per user list
const accountClusters = new Map(); // account id -> { at, list, error }
async function clustersOfAccount(a, force) {
  const hit = accountClusters.get(a.id);
  if (!force && hit && Date.now() - hit.at < 5 * 60_000) return hit;
  let v;
  try { v = { at: Date.now(), list: await discoverClusters(a) }; } catch (e) { v = { at: Date.now(), list: [], error: e.message }; }
  accountClusters.set(a.id, v);
  return v;
}
async function clusters(user, force = false) {
  if (cfg.demo) return DEMO_CLUSTERS;
  const accounts = await listAccounts(user);
  const results = await Promise.all(accounts.map((a) => clustersOfAccount(a, force)));
  const list = [];
  results.forEach((r, i) => {
    const a = accounts[i];
    if (r.error) list.push({ id: `${a.id}/-/error`, account: a.name, accountKey: a.id, accountId: a.accountId, region: '-', name: '(sign-in failed)', status: 'ERROR', error: r.error });
    else if (!r.list.length) list.push({ id: `${a.id}/-/none`, account: a.name, accountKey: a.id, accountId: a.accountId, region: a.regions.join(','), name: '(no EKS clusters found)', status: 'EMPTY' });
    else list.push(...r.list.map((c) => ({ ...c, route: routeFor(c, a) })));
  });
  return list;
}
function invalidateAccount(id) {
  accountClusters.delete(id);
  for (const k of accessOk.keys()) if (k.startsWith(`${id}|`)) accessOk.delete(k);
  clearKubeClients();
}

/** Resolve a cluster id for this user. 404 when it is not one of theirs. */
async function resolveCluster(user, id) {
  const c = (await clusters(user)).find((x) => x.id === id);
  if (!c) throw err(404, 'Cluster not found in your workspace. Refresh the page.');
  if (cfg.demo) return { cluster: c, account: null };
  if (!c.endpoint) throw err(502, c.error || 'Cluster is not reachable.');
  const account = await getAccountById(c.accountKey);
  if (!account) throw err(404, 'Account not found.');
  return { cluster: c, account };
}

// One cluster can be added by many users (each through their own account/role). Its data is
// fetched once and shared, but only with users whose own credentials were checked against the
// cluster in the last 10 minutes, so nobody sees a cluster they cannot reach themselves.
const accessOk = new Map(); // `${accountId}|${clusterKey}` -> time verified
const clusterKey = (c) => c.arn || c.id;
async function verifyAccess(cluster, account) {
  const k = `${account.id}|${clusterKey(cluster)}`;
  const t = accessOk.get(k);
  if (t && Date.now() - t < ACCESS_CHECK_MS) return;
  const kc = await kubeConfigFor(cluster, account);
  try {
    await kc.makeApiClient(k8s.CoreV1Api).listNamespace({ limit: 1 });
  } catch (e) {
    const code = e.code || e.statusCode;
    throw err(403, code === 401 || code === 403
      ? `This account's identity cannot read cluster ${cluster.name}. Add an EKS access entry for its role (see the Connect guide).`
      : e.tunnel ? e.message : `Cannot reach the Kubernetes API of ${cluster.name}: ${e.message}${cluster.publicAccess === false && routeFor(cluster, account) === 'public' ? ' (it has no public endpoint: set it to Private (SSM tunnel) on the account)' : ''}`);
  }
  accessOk.set(k, Date.now());
}
async function kcFor(user, id) {
  const { cluster, account } = await resolveCluster(user, id);
  await verifyAccess(cluster, account);
  return kubeConfigFor(cluster, account);
}

const snapCache = new Map(); // cluster key -> { at, data }
const inflight = new Map();
async function snapshot(user, id, { force = false, maxAge } = {}) {
  if (cfg.demo) {
    const hit = snapCache.get(id);
    if (!force && hit && Date.now() - hit.at < cfg.settings.refreshSeconds * 1000) return hit.data;
    const data = analyze(demoInventory(id), cfg.settings.costModel);
    snapCache.set(id, { at: Date.now(), data });
    return data;
  }
  const { cluster, account } = await resolveCluster(user, id);
  await verifyAccess(cluster, account);
  const key = clusterKey(cluster);
  const ttl = maxAge ?? cfg.settings.refreshSeconds * 1000;
  const hit = snapCache.get(key);
  let data;
  if (!force && hit && Date.now() - hit.at < ttl) data = hit.data;
  else {
    if (!inflight.has(key)) {
      inflight.set(key, (async () => {
        const raw = await collectInventory(cluster, account, cfg.settings);
        const d = analyze(raw, cfg.settings.costModel);
        snapCache.set(key, { at: Date.now(), data: d });
        recordSnapshot(key, d).catch((e) => console.warn('[db] snapshot not saved:', e.message));
        return d;
      })().finally(() => inflight.delete(key)));
    }
    data = await inflight.get(key);
  }
  // Show it under this user's own account name and cluster id.
  return { ...data, cluster: { ...data.cluster, id: cluster.id, account: cluster.account, accountId: cluster.accountId } };
}
const dropSnapshot = async (user, id) => {
  try { const { cluster } = await resolveCluster(user, id); snapCache.delete(clusterKey(cluster)); } catch { /* ignore */ }
};

/** Keep one cost sample per cluster/namespace per hour so trends can be shown later. */
async function recordSnapshot(key, s) {
  const hour = new Date(); hour.setUTCMinutes(0, 0, 0);
  const ts = hour.toISOString();
  const up = `INSERT INTO cost_snapshots (ts, cluster_id, namespace, hourly, cpu_req, cpu_used, mem_req_gib, mem_used_gib, pods) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (ts, cluster_id, namespace) DO UPDATE SET hourly=excluded.hourly, cpu_req=excluded.cpu_req, cpu_used=excluded.cpu_used, mem_req_gib=excluded.mem_req_gib, mem_used_gib=excluded.mem_used_gib, pods=excluded.pods`;
  for (const n of s.namespaces) await db.run(up, [ts, key, n.name, n.hourly, n.reqCpu, n.usageCpu || 0, n.reqMemGiB, n.usageMemGiB || 0, n.podCount]);
  await db.run(up, [ts, key, '_idle', s.totals.idleHourly, 0, 0, 0, 0, 0]);
  await db.run(up, [ts, key, '_control_plane', s.totals.controlPlaneHourly, 0, 0, 0, 0, 0]);
}

// ---------------------------------------------------------------- me, meta
app.get('/api/meta', wrap(async (req, res) => {
  const user = req.user;
  const hub = cfg.demo ? { arn: 'arn:aws:iam::111111111111:role/eks-lens-hub', account: '111111111111' } : await hubIdentity();
  res.json({
    demo: cfg.demo, hosted: isHosted(), readOnly: cfg.settings.readOnly, user,
    canExec: canExec(cfg, user), canWrite: canWrite(cfg, user), canReveal: canReveal(cfg, user),
    authTypes: allowedAuthTypes(), hub, templateUrl: process.env.CFN_TEMPLATE_URL || null,
    accounts: cfg.demo ? [...new Set(DEMO_CLUSTERS.map((c) => c.account))] : (await listAccounts(user)).map((a) => a.name),
    costModel: cfg.settings.costModel, db: db.dialect, kinds: Object.fromEntries(Object.entries(KINDS).filter(([, v]) => !v.hidden).map(([k, v]) => [k, v.label])),
  });
}));
// Sidebar layout per user: collapsed accounts/groups and hidden clusters. Stored server-side so it
// follows the user to any browser, and so the fleet view can skip hidden clusters.
const PREFS_MAX = 20_000;
const prefsKey = (u) => `prefs:${u.id}`;
async function userPrefs(u) {
  try { const v = await getSetting(prefsKey(u)); const p = v ? JSON.parse(v) : {}; return { collapsed: p.collapsed || {}, hidden: Array.isArray(p.hidden) ? p.hidden : [] }; } catch { return { collapsed: {}, hidden: [] }; }
}
app.get('/api/me/prefs', wrap(async (req, res) => res.json(await userPrefs(req.user))));
app.put('/api/me/prefs', wrap(async (req, res) => {
  const b = req.body || {};
  const collapsed = Object.fromEntries(Object.entries(b.collapsed && typeof b.collapsed === 'object' ? b.collapsed : {})
    .filter(([k, v]) => typeof k === 'string' && k.length < 300 && v === true));
  const hidden = [...new Set((Array.isArray(b.hidden) ? b.hidden : []).filter((x) => typeof x === 'string' && x.length < 300))];
  const json = JSON.stringify({ collapsed, hidden });
  if (json.length > PREFS_MAX) throw err(400, 'Too many saved sidebar settings.');
  await setSetting(prefsKey(req.user), json);
  res.json({ collapsed, hidden });
}));

app.post('/api/me/password', wrap(async (req, res) => {
  await Auth.changePassword(req.user, req.body || {});
  audit({ event: 'user.password_changed', user: req.user });
  res.setHeader('Set-Cookie', Auth.cookieHeader('', req, true));
  res.json({ ok: true, message: 'Password changed. Please sign in again.' });
}));
app.post('/api/me/external-id', wrap(async (req, res) => {
  const ext = await Auth.regenerateExternalId(req.user);
  audit({ event: 'user.external_id_rotated', user: req.user });
  res.json({ externalId: ext });
}));

// ---------------------------------------------------------------- admin: server identity
// The one AWS identity EKS Lens uses to assume every connected role. Set once by an admin.
const resetAwsCaches = () => { accountClusters.clear(); accessOk.clear(); snapCache.clear(); clearKubeClients?.(); };
const savedHub = async () => { const v = await getSetting('hub_keys'); return v ? JSON.parse(decrypt(v)) : null; };
app.get('/api/admin/hub', wrap(async (req, res) => {
  needAdmin(req);
  const k = await savedHub();
  res.json({
    source: k?.accessKeyId ? 'keys' : 'default', roleArn: k?.roleArn || process.env.HUB_ROLE_ARN || '', roleFrom: k?.roleArn ? 'app' : process.env.HUB_ROLE_ARN ? 'env' : null,
    accessKeyId: k?.accessKeyId ? `${k.accessKeyId.slice(0, 4)}…${k.accessKeyId.slice(-4)}` : null, hub: await hubIdentity(),
  });
}));
app.put('/api/admin/hub', wrap(async (req, res) => {
  needAdmin(req);
  const prev = (await savedHub()) || {};
  const roleArn = String(req.body?.roleArn || '').trim();
  let accessKeyId = String(req.body?.accessKeyId || '').trim();
  let secretAccessKey = String(req.body?.secretAccessKey || '').trim();
  if (!accessKeyId && !secretAccessKey && !req.body?.clearKeys) ({ accessKeyId = '', secretAccessKey = '' } = prev); // keep saved keys
  if (roleArn && !/^arn:aws[\w-]*:iam::\d{12}:role\/.+/.test(roleArn)) throw err(400, 'Hub role ARN looks wrong (arn:aws:iam::123456789012:role/eks-lens-hub).');
  if (accessKeyId && !/^AKIA[A-Z0-9]{12,}$/.test(accessKeyId)) throw err(400, 'Use a long-term IAM user access key (starts with AKIA).');
  if (accessKeyId && !secretAccessKey) throw err(400, 'Secret access key is required.');
  let r;
  try { r = await tryHubConfig({ accessKeyId, secretAccessKey, roleArn }); } catch (e) {
    throw err(400, roleArn ? `Could not assume ${roleArn}: ${e.message}. Check that the role's trust policy allows the IAM user.` : `AWS rejected these credentials: ${e.message}`);
  }
  if (/:root$/.test(r.launcher)) throw err(400, 'These are root account keys. Create an IAM user (e.g. eks-lens-local) instead.');
  const cfgHub = { accessKeyId: accessKeyId || undefined, secretAccessKey: secretAccessKey || undefined, roleArn: roleArn || undefined };
  await setSetting('hub_keys', encrypt(JSON.stringify(cfgHub)));
  setHubConfig(cfgHub); resetAwsCaches();
  audit({ event: 'admin.hub_set', user: req.user, launcher: r.launcher, hub: r.hub });
  res.json({ ok: true, launcher: r.launcher, hub: await hubIdentity() });
}));
app.delete('/api/admin/hub', wrap(async (req, res) => {
  needAdmin(req);
  await setSetting('hub_keys', null);
  setHubConfig(null); resetAwsCaches();
  audit({ event: 'admin.hub_cleared', user: req.user });
  res.json({ ok: true, hub: await hubIdentity() });
}));

// ---------------------------------------------------------------- admin: users
app.get('/api/admin/users', wrap(async (req, res) => { needAdmin(req); res.json(await Auth.listUsers()); }));
app.post('/api/admin/users', wrap(async (req, res) => {
  needAdmin(req);
  const u = await Auth.adminCreateUser(req.body || {});
  audit({ event: 'admin.user_create', user: req.user, target: u.email, role: u.role });
  res.json(u);
}));
app.patch('/api/admin/users/:id', wrap(async (req, res) => {
  needAdmin(req);
  const u = await Auth.updateUser(req.user, req.params.id, req.body || {});
  audit({ event: 'admin.user_update', user: req.user, target: u.email, status: req.body.status, role: req.body.role });
  res.json(u);
}));
app.post('/api/admin/users/:id/password', wrap(async (req, res) => {
  needAdmin(req);
  await Auth.resetPassword(req.params.id, req.body?.password);
  audit({ event: 'admin.password_reset', user: req.user, target: req.params.id });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- accounts (own workspace only)
app.get('/api/accounts', wrap(async (req, res) => res.json((await listAccounts(req.user, { includeDisabled: true })).map(publicAccount))));

app.post('/api/accounts/test', wrap(async (req, res) => {
  const errs = validateInput({ ...req.body, name: req.body.name || 'test' });
  if (errs.length) throw err(400, errs.join(' '));
  const a = await draftAccount(req.user, req.body, req.body.id);
  if (a.authType === 'keys' && (!a.accessKeyId || !a.secretAccessKey)) throw err(400, 'Enter the access key ID and secret access key.');
  const identity = await whoAmI(a);
  let clustersFound = []; let clusterError = null;
  try {
    const found = await discoverClusters({ ...a, id: `test-${Date.now()}` });
    clustersFound = await Promise.all(found.map(async (c) => {
      let k8sAccess = 'unknown';
      const route = routeFor(c, a);
      if (c.endpoint) {
        try { await (await kubeConfigFor(c, a)).makeApiClient(k8s.CoreV1Api).listNamespace({ limit: 1 }); k8sAccess = 'ok'; }
        catch (e) {
          if (e.code === 401 || e.code === 403) k8sAccess = 'no access entry';
          else if (e.tunnel) k8sAccess = e.message;
          else if (route === 'public' && !c.publicAccess) k8sAccess = 'unreachable: this cluster has no public endpoint. Set it to Private (SSM tunnel).';
          else k8sAccess = `unreachable (${e.message.slice(0, 80)})${c.privateAccess && route === 'public' ? '. If your network can\'t reach it, set it to Private (SSM tunnel).' : ''}`;
        }
      }
      return { name: c.name, region: c.region, version: c.version, status: c.status, k8sAccess, route, network: a.network?.[c.name] || 'auto', publicAccess: c.publicAccess, vpcId: c.vpcId };
    }));
  } catch (e) { clusterError = e.message; }
  let regions = null;
  try { regions = await resolveRegions(a); } catch { /* ignore */ }
  res.json({ identity, clusters: clustersFound, clusterError, regionsScanned: regions });
}));

app.post('/api/accounts', wrap(async (req, res) => {
  const errs = validateInput(req.body);
  if (errs.length) throw err(400, errs.join(' '));
  const existing = await listAccounts(req.user, { includeDisabled: true });
  if (existing.some((a) => a.name === req.body.name.trim())) throw err(409, `You already have an account named "${req.body.name}".`);
  if (!req.body.accountId) { try { req.body.accountId = (await whoAmI(await draftAccount(req.user, req.body))).account; } catch { /* filled in later from the cluster ARN */ } }
  const id = await saveAccount(req.user, req.body);
  audit({ event: 'account.create', user: req.user, name: req.body.name, authType: req.body.authType });
  res.json({ id });
}));

app.put('/api/accounts/:id', wrap(async (req, res) => {
  const all = await listAccounts(req.user, { includeDisabled: true });
  const cur = all.find((a) => a.id === req.params.id);
  if (!cur) throw err(404, 'Account not found.');
  if (cur.source !== 'db') throw err(400, 'This account comes from config/accounts.yaml. Edit that file, or add it again here.');
  const errs = validateInput(req.body);
  if (errs.length) throw err(400, errs.join(' '));
  if (all.some((a) => a.name === req.body.name.trim() && a.id !== cur.id)) throw err(409, `You already have an account named "${req.body.name}".`);
  if (!req.body.accountId) req.body.accountId = cur.accountId;
  await saveAccount(req.user, req.body, cur.id);
  forgetAccount(cur); invalidateAccount(cur.id); closeTunnels(`${cur.id}|`);
  audit({ event: 'account.update', user: req.user, name: req.body.name });
  res.json({ ok: true });
}));

app.delete('/api/accounts/:id', wrap(async (req, res) => {
  const cur = (await listAccounts(req.user, { includeDisabled: true })).find((a) => a.id === req.params.id);
  if (!cur) throw err(404, 'Account not found.');
  if (cur.source !== 'db') throw err(400, 'This account comes from config/accounts.yaml. Remove it from that file.');
  await deleteAccount(req.user, cur.id);
  forgetAccount(cur); invalidateAccount(cur.id); closeTunnels(`${cur.id}|`);
  audit({ event: 'account.delete', user: req.user, name: cur.name });
  res.json({ ok: true });
}));

// CloudFormation template for connecting an account (pre-filled with this server's hub role + the user's External ID)
app.get('/api/onboarding/template', wrap(async (req, res) => {
  const { readFile } = await import('node:fs/promises');
  const tpl = await readFile(path.join(__dirname, '../deploy/cloudformation/eks-lens-account-role.yaml'), 'utf8');
  const hub = await hubIdentity();
  const roleName = `eks-lens-${req.user.externalId.slice(5, 13)}`;
  const filled = tpl
    .replace(/(  HubRoleArn:\n    Type: String\n)/, `$1    Default: "${hub.arn || ''}"\n`)
    .replace(/(  ExternalId:\n    Type: String\n)/, `$1    Default: "${req.user.externalId}"\n`)
    .replace(/(  RoleName:\n    Type: String\n    Default: )"[^"]*"/, `$1"${roleName}"`);
  res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="eks-lens-account-role.yaml"');
  res.send(filled);
}));

// ---------------------------------------------------------------- inventory
app.get('/api/clusters', wrap(async (req, res) => {
  const list = await clusters(req.user, req.query.refresh === '1');
  res.json(list.map(({ caData, endpoint, ...c }) => c));
}));
app.get('/api/snapshot', wrap(async (req, res) => res.json(await snapshot(req.user, req.query.cluster, { force: req.query.refresh === '1' }))));

app.get('/api/fleet', wrap(async (req, res) => {
  const hidden = new Set((await userPrefs(req.user)).hidden);
  const list = (await clusters(req.user)).filter((c) => !hidden.has(c.id)); // hidden clusters are not fetched
  const active = list.filter((c) => c.status === 'ACTIVE');
  // The fleet view refreshes each cluster at most every 5 minutes (FLEET_REFRESH_SECONDS).
  const rows = await Promise.allSettled(active.map((c) => snapshot(req.user, c.id, { maxAge: FLEET_MAX_AGE })));
  const byId = Object.fromEntries(active.map((c, i) => [c.id, rows[i]]));
  res.json(list.map(({ caData, endpoint, ...c }) => {
    const r = byId[c.id];
    if (!r) return c;
    return r.status === 'fulfilled'
      ? { ...c, totals: r.value.totals, topNamespaces: r.value.namespaces.slice(0, 3).map((n) => ({ name: n.name, monthly: n.monthly })), defaultInUse: r.value.namespaces.some((n) => n.flags.some((f) => f.code === 'DEFAULT_IN_USE')), findings: r.value.namespaces.reduce((a, n) => a + n.flags.filter((f) => f.level !== 'info').length, 0) }
      : { ...c, error: r.reason?.message };
  }));
}));

app.get('/api/history', wrap(async (req, res) => {
  if (cfg.demo) return res.json([]);
  const { cluster } = await resolveCluster(req.user, req.query.cluster);
  const days = Math.min(Number(req.query.days || 30), 365);
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  res.json(await db.all('SELECT ts, namespace, hourly FROM cost_snapshots WHERE cluster_id = $1 AND ts >= $2 ORDER BY ts', [clusterKey(cluster), since]));
}));

app.get('/api/events', wrap(async (req, res) => {
  const { cluster, ns, pod } = req.query;
  if (cfg.demo) {
    const t = new Date().toISOString();
    return res.json(/orders-consumer/.test(pod)
      ? [{ type: 'Warning', reason: 'BackOff', message: 'Back-off restarting failed container orders-consumer', count: 412, last: t }]
      : /preview/.test(pod) ? [{ type: 'Warning', reason: 'FailedScheduling', message: '0/6 nodes are available: 6 Insufficient cpu. preemption: 0/6 nodes are available.', count: 88, last: t }]
        : [{ type: 'Normal', reason: 'Started', message: 'Started container', count: 1, last: t }]);
  }
  const core = (await kcFor(req.user, cluster)).makeApiClient(k8s.CoreV1Api);
  const ev = await core.listNamespacedEvent({ namespace: ns, fieldSelector: `involvedObject.name=${pod}` });
  res.json(ev.items.map((e) => ({ type: e.type, reason: e.reason, message: e.message, count: e.count || 1, last: e.lastTimestamp || e.eventTime || e.metadata.creationTimestamp }))
    .sort((a, b) => String(b.last).localeCompare(String(a.last))));
}));

// ---------------------------------------------------------------- config & storage resources
app.get('/api/resources', wrap(async (req, res) => {
  const { cluster, kind, ns } = req.query;
  const snap = await snapshot(req.user, cluster).catch(() => null);
  if (cfg.demo) return res.json(demoResources(snap, kind, ns));
  res.json(await listResources(await kcFor(req.user, cluster), kind, ns, usageIndex(snap)));
}));

app.get('/api/resource', wrap(async (req, res) => {
  const { cluster, kind, ns, name } = req.query;
  const reveal = req.query.reveal === '1';
  if (reveal) { needReveal(req); audit({ event: 'secret.reveal', user: req.user, cluster, ns, name, kind }); }
  if (cfg.demo) {
    const r = demoReadObject(kind, ns, name, reveal);
    const { default: YAML } = await import('yaml');
    return res.json({ ...r, yaml: YAML.stringify(r.object) });
  }
  res.json(await readResource(await kcFor(req.user, cluster), kind, ns, name, reveal));
}));

app.post('/api/apply', wrap(async (req, res) => {
  const { cluster, yaml, dryRun, namespace } = req.body;
  if (!dryRun) needWrite(req);
  if (!yaml?.trim()) throw err(400, 'YAML is empty.');
  audit({ event: dryRun ? 'apply.dryrun' : 'apply', user: req.user, cluster, bytes: yaml.length, kinds: (yaml.match(/^kind:\s*(\S+)/gm) || []).map((s) => s.split(':')[1].trim()) });
  if (cfg.demo) {
    const { parseManifests } = await import('./resources.js');
    const docs = parseManifests(yaml);
    return res.json({ demo: true, results: docs.map((o) => ({ kind: o.kind, name: o.metadata.name, namespace: o.metadata.namespace || namespace || 'default', ok: true, action: dryRun ? 'validated (demo)' : 'applied (demo, nothing changed)' })) });
  }
  const results = await applyManifests(await kcFor(req.user, cluster), yaml, { dryRun: !!dryRun, defaultNamespace: namespace || 'default' });
  if (!dryRun) await dropSnapshot(req.user, cluster);
  res.json({ results });
}));

app.post('/api/delete', wrap(async (req, res) => {
  needWrite(req);
  const { cluster, kind, ns, name } = req.body;
  audit({ event: 'delete', user: req.user, cluster, kind, ns, name });
  if (cfg.demo) return res.json({ ok: true, demo: true, message: `Deleted ${kind} ${name} (demo, nothing changed)` });
  await deleteResource(await kcFor(req.user, cluster), kind, ns, name);
  await dropSnapshot(req.user, cluster);
  res.json({ ok: true, message: `Deleted ${kind} ${ns ? ns + '/' : ''}${name}` });
}));

app.post('/api/workload', wrap(async (req, res) => {
  needWrite(req);
  const { cluster, action, kind, ns, name, replicas } = req.body;
  audit({ event: `workload.${action}`, user: req.user, cluster, kind, ns, name, replicas });
  if (cfg.demo) return res.json({ ok: true, demo: true, message: `${action} ${kind} ${name}${action === 'scale' ? ` to ${replicas}` : ''} (demo, nothing changed)` });
  const r = await workloadAction(await kcFor(req.user, cluster), { action, kind, namespace: ns, name, replicas });
  await dropSnapshot(req.user, cluster);
  res.json(r);
}));

// ---------------------------------------------------------------- AWS Secrets Manager (per cluster's account + region)
async function smTarget(req) {
  const id = req.query.cluster || req.body?.cluster;
  const { cluster, account } = await resolveCluster(req.user, id);
  return { account, region: req.query.region || req.body?.region || cluster.region, cluster };
}
app.get('/api/sm', wrap(async (req, res) => {
  if (cfg.demo) return res.json(DEMO_SM);
  const { account, region } = await smTarget(req);
  res.json(await SM.listSecrets(account, region));
}));
app.get('/api/sm/value', wrap(async (req, res) => {
  needReveal(req);
  audit({ event: 'sm.reveal', user: req.user, cluster: req.query.cluster, secret: req.query.id, region: req.query.region });
  if (cfg.demo) return res.json(demoSmValue(req.query.id));
  const { account, region } = await smTarget(req);
  res.json(await SM.getSecretValue(account, region, req.query.id));
}));
app.post('/api/sm/value', wrap(async (req, res) => {
  needWrite(req);
  audit({ event: 'sm.update', user: req.user, cluster: req.body.cluster, secret: req.body.id, region: req.body.region });
  if (cfg.demo) return res.json({ ok: true, demo: true });
  const { account, region } = await smTarget(req);
  res.json(await SM.putSecretValue(account, region, req.body.id, req.body.value));
}));
app.post('/api/sm/create', wrap(async (req, res) => {
  needWrite(req);
  audit({ event: 'sm.create', user: req.user, cluster: req.body.cluster, secret: req.body.name, region: req.body.region });
  if (cfg.demo) return res.json({ ok: true, demo: true });
  const { account, region } = await smTarget(req);
  res.json(await SM.createSecret(account, region, req.body));
}));

// Activity log: your own entries; admins can add ?all=1
app.get('/api/audit', wrap(async (req, res) => {
  const limit = Math.min(Number(req.query.limit || 200), 1000);
  const all = req.query.all === '1' && req.user.role === 'admin';
  res.json(all
    ? await db.all(`SELECT ts, user_name, event, cluster_id, detail FROM audit_log ORDER BY ts DESC LIMIT ${limit}`)
    : await db.all(`SELECT ts, user_name, event, cluster_id, detail FROM audit_log WHERE user_id = $1 ORDER BY ts DESC LIMIT ${limit}`, [req.user.id]));
}));

// ---------------------------------------------------------------- WebSockets: logs, exec, kubectl console
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', async (req, socket, head) => {
  const deny = (code, text) => { socket.write(`HTTP/1.1 ${code} ${text}\r\n\r\n`); socket.destroy(); };
  // Cross-site WebSocket hijacking guard: the page opening the socket must be ours.
  if (req.headers.origin) { try { if (new URL(req.headers.origin).host !== req.headers.host) return deny(403, 'Forbidden'); } catch { return deny(403, 'Forbidden'); } }
  let user;
  try { user = await Auth.userFromToken(Auth.readCookie(req)); } catch { user = null; }
  if (!user) return deny(401, 'Unauthorized');
  wss.handleUpgrade(req, socket, head, (ws) => {
    const url = new URL(req.url, 'http://x');
    const q = Object.fromEntries(url.searchParams);
    const ctx = { cfg, user, q, kcFor: (id) => kcFor(user, id), snapshot: (id) => snapshot(user, id) };
    const route = { '/ws/logs': handleLogs, '/ws/exec': handleExec, '/ws/kubectl': handleKubectl }[url.pathname];
    if (!route) return ws.close(1008, 'unknown route');
    route(ws, ctx).catch((e) => {
      try { ws.send(`\r\n\x1b[31m[eks-lens] ${e.body?.message || e.message}\x1b[0m\r\n`); ws.close(1011); } catch {}
    });
  });
});

setInterval(() => Auth.purgeExpiredSessions(), 3600_000).unref();

server.listen(PORT, HOST, async () => {
  const users = await Auth.userCount().catch(() => 0);
  audit({ event: 'startup', demo: cfg.demo, hosted: isHosted(), users, readOnly: cfg.settings.readOnly, db: db.dialect });
  console.log(`EKS Lens listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}${cfg.demo ? '  (DEMO_MODE)' : ''}  · mode: ${isHosted() ? 'hosted' : 'local'} · database: ${db.dialect}${db.file ? ` (${db.file})` : ''}`);
  if (!users) console.log('No users yet: open the page and create the first account (it becomes the admin).');
});
