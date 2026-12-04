// AWS side: credentials per account, cluster discovery, EKS bearer tokens.
import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { EKSClient, ListClustersCommand, DescribeClusterCommand } from '@aws-sdk/client-eks';
import { EC2Client, DescribeRegionsCommand } from '@aws-sdk/client-ec2';
import { IAMClient, GetRoleCommand } from '@aws-sdk/client-iam';
import { fromNodeProviderChain, fromIni } from '@aws-sdk/credential-providers';
import { SignatureV4 } from '@smithy/signature-v4';
import { HttpRequest } from '@smithy/protocol-http';
import { Sha256 } from '@aws-crypto/sha256-js';

// EKS Lens's own identity ("hub"). Customers' roles trust ONE ARN: the hub role (eks-lens-hub).
//
//   Hosted (EKS Pod Identity): the pod already IS eks-lens-hub. Nothing to configure.
//   Local testing: a small IAM user (keys saved in the app, Server identity) assumes eks-lens-hub first,
//                  then eks-lens-hub assumes the customer's role. Same trust policy as hosted, so
//                  customers never have to change anything when EKS Lens moves to the cloud.
//
// Hub role ARN: saved in the app, else HUB_ROLE_ARN. Without one, whatever identity the server
// runs as is used directly (and shown to users as the ARN to trust).
const chainCreds = fromNodeProviderChain();
let hubKeys = null; // { accessKeyId, secretAccessKey } of the local launcher user
let hubRoleSaved = null;
let hubCache = null; // { at, v } result of hubIdentity()
let hubRoleCreds = null; // { creds, exp } after assuming the hub role
let baseIsHub = null; // the base identity already is the hub role (Pod Identity)
const credCache = new Map(); // account id -> { creds, exp }

const hubRoleArn = () => hubRoleSaved || process.env.HUB_ROLE_ARN || null;
const launcherCreds = async () => (hubKeys ? { ...hubKeys } : chainCreds());
const stsRegion = () => process.env.AWS_REGION || 'us-east-1';
const roleNameOf = (arn) => String(arn).split('/').pop();

async function hubCreds() {
  const role = hubRoleArn();
  const base = await launcherCreds();
  if (!role) return base;
  if (baseIsHub === null) {
    const me = await new STSClient({ credentials: base, region: stsRegion() }).send(new GetCallerIdentityCommand({}));
    baseIsHub = me.Arn.includes(`:assumed-role/${roleNameOf(role)}/`) && me.Account === role.split(':')[4];
  }
  if (baseIsHub) return base;
  if (hubRoleCreds && hubRoleCreds.exp - Date.now() > 5 * 60_000) return hubRoleCreds.creds;
  const out = await new STSClient({ credentials: base, region: stsRegion() })
    .send(new AssumeRoleCommand({ RoleArn: role, RoleSessionName: 'eks-lens-hub', DurationSeconds: 3600 }));
  const c = out.Credentials;
  hubRoleCreds = { creds: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken }, exp: c.Expiration.getTime() };
  return hubRoleCreds.creds;
}
const baseCreds = () => hubCreds();

export function setHubConfig(k) {
  hubKeys = k?.accessKeyId && k?.secretAccessKey ? { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey } : null;
  hubRoleSaved = k?.roleArn || null;
  hubCache = null; hubRoleCreds = null; baseIsHub = null;
  credCache.clear();
}
export const setHubKeys = setHubConfig; // older name
export const hubSource = () => (hubKeys ? 'keys' : 'default');
/** Check a pair of keys before saving them as the server identity. */
export async function identityOfKeys(k) {
  const sts = new STSClient({ credentials: { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey }, region: stsRegion() });
  return sts.send(new GetCallerIdentityCommand({}));
}
/** Try a hub configuration without saving it: launcher -> (assume hub role). Returns the hub's identity. */
export async function tryHubConfig({ accessKeyId, secretAccessKey, roleArn }) {
  const base = accessKeyId ? { accessKeyId, secretAccessKey } : await chainCreds();
  const me = await new STSClient({ credentials: base, region: stsRegion() }).send(new GetCallerIdentityCommand({}));
  if (!roleArn) return { launcher: me.Arn, hub: me.Arn };
  if (me.Arn.includes(`:assumed-role/${roleNameOf(roleArn)}/`)) return { launcher: me.Arn, hub: roleArn };
  const out = await new STSClient({ credentials: base, region: stsRegion() })
    .send(new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: 'eks-lens-hub-check', DurationSeconds: 900 }));
  return { launcher: me.Arn, hub: out.AssumedRoleUser.Arn };
}
const profileCreds = new Map(); // profile -> provider

/** Sign-in identity: static access keys, a local AWS profile, or the default chain. */
function sourceCreds(account) {
  if (account.authType === 'keys') {
    return { accessKeyId: account.accessKeyId, secretAccessKey: account.secretAccessKey, sessionToken: account.sessionToken || undefined };
  }
  if (account.authType === 'profile' || account.profile) {
    if (!profileCreds.has(account.profile)) profileCreds.set(account.profile, fromIni({ profile: account.profile }));
    return profileCreds.get(account.profile);
  }
  return baseCreds;
}

/** Credentials for an account: its sign-in identity, then optionally an assumed role (cached ~50 min). */
export async function credentialsFor(account) {
  if (!account.roleArn) return sourceCreds(account);
  const ck = `${account.id || account.name}:${account.roleArn}`;
  const hit = credCache.get(ck);
  if (hit && hit.exp - Date.now() > 5 * 60_000) return hit.creds;
  const sts = new STSClient({ credentials: sourceCreds(account), region: firstRegion(account) });
  const out = await sts.send(new AssumeRoleCommand({ RoleArn: account.roleArn, RoleSessionName: 'eks-lens', ExternalId: account.externalId?.trim() || undefined, DurationSeconds: 3600 }));
  const c = out.Credentials;
  const creds = { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken };
  credCache.set(ck, { creds, exp: c.Expiration.getTime() });
  return creds;
}
export function forgetAccount(account) {
  for (const k of credCache.keys()) if (k.startsWith(`${account.id || account.name}:`)) credCache.delete(k);
}

const firstRegion = (a) => (a.regions || []).find((r) => r !== 'all') || 'us-east-1';

/**
 * The ARN customers' roles must trust: the hub role when one is set (checked by actually
 * assuming it), otherwise whatever identity the server runs as.
 */
export async function hubIdentity() {
  if (hubCache && Date.now() - hubCache.at < 3600_000) return hubCache.v;
  const role = hubRoleArn();
  try {
    const r = await new STSClient({ credentials: baseCreds, region: stsRegion() }).send(new GetCallerIdentityCommand({}));
    let arn = role;
    if (!arn) {
      // arn:aws:sts::123:assumed-role/RoleName/session  ->  arn:aws:iam::123:role/RoleName
      const m = r.Arn.match(/^arn:(aws[\w-]*):sts::(\d{12}):assumed-role\/([^/]+)\//);
      arn = m ? `arn:${m[1]}:iam::${m[2]}:role/${m[3]}` : r.Arn;
      // Roles with a path (e.g. SSO roles under aws-reserved/...) need the full ARN in trust policies.
      if (m) {
        try { arn = (await new IAMClient({ credentials: baseCreds, region: 'us-east-1' }).send(new GetRoleCommand({ RoleName: m[3] }))).Role.Arn; } catch { /* keep the short form */ }
      }
    }
    hubCache = { at: Date.now(), v: { arn, account: r.Account, role: !!role, source: hubSource() } };
  } catch (e) {
    hubCache = { at: Date.now() - 3300_000, v: { arn: null, roleArn: role, error: e.message, source: hubSource() } };
  }
  return hubCache.v;
}

export async function whoAmI(account) {
  const sts = new STSClient({ credentials: await credentialsFor(account), region: firstRegion(account) });
  const r = await sts.send(new GetCallerIdentityCommand({}));
  return { account: r.Account, arn: r.Arn, userId: r.UserId };
}

const regionCache = new Map();
/** Expand ["all"] into every region enabled for the account. */
export async function resolveRegions(account) {
  if (!account.regions?.includes('all')) return account.regions;
  const key = account.id || account.name;
  const hit = regionCache.get(key);
  if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.list;
  const ec2 = new EC2Client({ credentials: await credentialsFor(account), region: 'us-east-1' });
  const r = await ec2.send(new DescribeRegionsCommand({}));
  const list = r.Regions.map((x) => x.RegionName).sort();
  regionCache.set(key, { at: Date.now(), list });
  return list;
}

/** All clusters reachable for one account across its regions. */
export async function discoverClusters(account) {
  const credentials = await credentialsFor(account);
  const regions = await resolveRegions(account);
  const perRegion = await Promise.all(regions.map(async (region) => {
    const eks = new EKSClient({ credentials, region });
    const found = [];
    let names = account.clusters;
    if (!names) {
      names = [];
      try {
        let nextToken;
        do {
          const r = await eks.send(new ListClustersCommand({ nextToken }));
          names.push(...(r.clusters || []));
          nextToken = r.nextToken;
        } while (nextToken);
      } catch (e) {
        // Regions that are not enabled or not allowed are skipped when scanning "all".
        if (account.regions.includes('all')) return [];
        throw e;
      }
    }
    for (const name of names) {
      try {
        const { cluster } = await eks.send(new DescribeClusterCommand({ name }));
        found.push({
          id: `${account.id}/${region}/${name}`, arn: cluster.arn, account: account.name, accountKey: account.id, accountId: cluster.arn?.split(':')[4] || account.accountId || '',
          region, name, version: cluster.version, status: cluster.status, endpoint: cluster.endpoint,
          caData: cluster.certificateAuthority?.data, platformVersion: cluster.platformVersion,
          supportType: cluster.upgradePolicy?.supportType,
          vpcId: cluster.resourcesVpcConfig?.vpcId, publicAccess: cluster.resourcesVpcConfig?.endpointPublicAccess !== false,
          privateAccess: !!cluster.resourcesVpcConfig?.endpointPrivateAccess, publicCidrs: cluster.resourcesVpcConfig?.publicAccessCidrs,
          network: account.network?.[name] || 'auto',
        });
      } catch (e) {
        if (account.clusters) found.push({ id: `${account.id}/${region}/${name}`, account: account.name, accountKey: account.id, accountId: account.accountId, region, name, status: 'UNREACHABLE', error: e.message });
      }
    }
    return found;
  }));
  return perRegion.flat();
}

/**
 * EKS bearer token = "k8s-aws-v1." + base64url(presigned STS GetCallerIdentity URL),
 * with the cluster name bound in the signed x-k8s-aws-id header. Same as `aws eks get-token`.
 * Signed locally; no AWS API call is made here.
 */
export async function eksToken(account, region, clusterName) {
  const credentials = await credentialsFor(account);
  const hostname = `sts.${region}.amazonaws.com`;
  const signer = new SignatureV4({ credentials, region, service: 'sts', sha256: Sha256 });
  const req = new HttpRequest({
    method: 'GET', protocol: 'https:', hostname, path: '/',
    query: { Action: 'GetCallerIdentity', Version: '2011-06-15' },
    headers: { host: hostname, 'x-k8s-aws-id': clusterName },
  });
  const signed = await signer.presign(req, { expiresIn: 60 });
  const qs = Object.entries(signed.query)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(Array.isArray(v) ? v[0] : v)}`)
    .join('&');
  return 'k8s-aws-v1.' + Buffer.from(`https://${hostname}/?${qs}`).toString('base64url');
}
