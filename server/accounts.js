// AWS accounts, per user. Every account row belongs to one user (owner_id) and is only ever
// returned for that user. Secrets never leave the server.
//
// Sign-in methods
//   role     Recommended. EKS Lens' own identity (the hub: Pod Identity / instance role when hosted,
//            your local default credentials when run on a laptop) assumes a role in the user's
//            account, with the user's own External ID. No keys are stored.
//   keys     An IAM user's access key + secret, stored encrypted.
//   profile  A local AWS CLI profile (laptop use only, hidden in hosted mode).
//   default  The server's default credentials directly (laptop use only, hidden in hosted mode).
import crypto from 'node:crypto';
import { db } from './db.js';
import { encrypt, decrypt } from './crypto.js';
import { NETWORK_MODES } from './tunnel.js';

export const isHosted = () => (process.env.DEPLOYMENT_MODE || 'local') === 'hosted';
// The Connect form offers IAM role and access keys. AWS CLI profiles / server default credentials
// are only for laptop testing and must be switched on with ALLOW_LOCAL_CREDENTIALS=true.
// Hosted (the cloud product): IAM role only. Access keys can be re-enabled with ALLOW_ACCESS_KEYS=true.
// Local (laptop): IAM role or access keys; AWS CLI profiles only with ALLOW_LOCAL_CREDENTIALS=true.
export const allowedAuthTypes = () => {
  if (isHosted()) return process.env.ALLOW_ACCESS_KEYS === 'true' ? ['role', 'keys'] : ['role'];
  return process.env.ALLOW_LOCAL_CREDENTIALS === 'true' ? ['role', 'keys', 'profile', 'default'] : ['role', 'keys'];
};

// accounts.yaml (optional, read-only in the UI) - visible to admins only
let fileAccounts = [];
export function setFileAccounts(list) {
  fileAccounts = list.map((a) => ({
    ...a, id: `file:${a.name}`, source: 'file', ownerId: null,
    authType: a.profile ? 'profile' : a.roleArn ? 'role' : 'default', enabled: true,
  }));
}

const fromRow = (r) => ({
  id: r.id, source: 'db', ownerId: r.owner_id, name: r.name, accountId: r.account_id || '', authType: r.auth_type,
  profile: r.profile || undefined, accessKeyId: r.access_key_id || undefined,
  secretAccessKey: r.secret_enc ? decrypt(r.secret_enc) : undefined,
  sessionToken: r.session_token_enc ? decrypt(r.session_token_enc) : undefined,
  roleArn: r.role_arn || '', externalId: r.external_id || undefined,
  regions: JSON.parse(r.regions || '[]'), clusters: r.clusters ? JSON.parse(r.clusters) : null, network: r.network ? JSON.parse(r.network) : {},
  enabled: !!Number(r.enabled), createdAt: r.created_at, updatedAt: r.updated_at,
});

/** Accounts visible to one user. user = { id, role } */
export async function listAccounts(user, { includeDisabled = false } = {}) {
  if (!user) return [];
  const rows = (await db.all('SELECT * FROM aws_accounts WHERE owner_id = $1 ORDER BY name', [user.id])).map(fromRow);
  const names = new Set(rows.map((r) => r.name));
  const files = user.role === 'admin' ? fileAccounts.filter((a) => !names.has(a.name)) : [];
  const all = [...files, ...rows];
  return includeDisabled ? all : all.filter((a) => a.enabled);
}

/** Every enabled account of every active user (used to share cluster fetches). */
export async function getAccountById(id) {
  if (id?.startsWith('file:')) return fileAccounts.find((a) => a.id === id) || null;
  const r = (await db.all('SELECT * FROM aws_accounts WHERE id = $1', [id]))[0];
  return r ? fromRow(r) : null;
}

/** Safe view for the browser: no secret material. */
export function publicAccount(a) {
  return {
    id: a.id, source: a.source, name: a.name, accountId: a.accountId, authType: a.authType,
    profile: a.profile, accessKeyId: a.accessKeyId ? `${a.accessKeyId.slice(0, 4)}…${a.accessKeyId.slice(-4)}` : undefined,
    hasSecret: !!a.secretAccessKey, hasSessionToken: !!a.sessionToken,
    roleArn: a.roleArn, externalId: a.externalId, regions: a.regions, clusters: a.clusters, network: a.network || {}, enabled: a.enabled,
    createdAt: a.createdAt, updatedAt: a.updatedAt,
  };
}

export function validateInput(b) {
  const errs = [];
  if (!b.name || !/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,62}$/.test(b.name)) errs.push('Name: letters, numbers, space . _ - (max 63).');
  if (!allowedAuthTypes().includes(b.authType)) errs.push(`Sign-in method must be one of: ${allowedAuthTypes().join(', ')}.`);
  if (b.authType === 'profile' && !b.profile) errs.push('Profile name is required.');
  if (b.authType === 'role' && !b.roleArn) errs.push('Role ARN is required.');
  if (b.accountId && !/^\d{12}$/.test(b.accountId)) errs.push('AWS account ID must be 12 digits.');
  if (b.roleArn && !/^arn:aws[\w-]*:iam::\d{12}:role\/.+/.test(b.roleArn)) errs.push('Role ARN looks wrong (arn:aws:iam::123456789012:role/Name).');
  if (!Array.isArray(b.regions) || !b.regions.length) errs.push('Pick at least one region, or "all".');
  if (b.network != null && (typeof b.network !== 'object' || Array.isArray(b.network)
    || Object.entries(b.network).some(([k, v]) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(k) || !NETWORK_MODES.includes(v)))) errs.push('Network: each cluster must be auto, public or ssm.');
  return errs;
}

/**
 * External ID actually used. For "role" accounts in hosted mode it is always the owner's own
 * External ID, so nobody can point EKS Lens at a role that trusts someone else's ID
 * (the "confused deputy" problem). On a laptop a custom one is allowed (e.g. "eks-lens").
 */
function effectiveExternalId(b, owner) {
  if (b.authType === 'role' && isHosted()) return owner.externalId;
  const v = String(b.externalId || '').trim();
  if (b.authType === 'role') return v || owner.externalId;
  return v || null;
}

const cleanNetwork = (n) => Object.fromEntries(Object.entries(n || {}).filter(([, v]) => v && v !== 'auto'));

export async function saveAccount(owner, b, existingId) {
  const now = new Date().toISOString();
  const prev = existingId ? (await db.all('SELECT * FROM aws_accounts WHERE id = $1 AND owner_id = $2', [existingId, owner.id]))[0] : null;
  if (existingId && !prev) throw Object.assign(new Error('Account not found.'), { status: 404 });
  const keys = b.authType === 'keys';
  const secretEnc = keys ? (b.secretAccessKey ? encrypt(b.secretAccessKey) : prev?.secret_enc) : null;
  const tokenEnc = keys ? (b.sessionToken ? encrypt(b.sessionToken) : b.clearSessionToken ? null : prev?.session_token_enc) : null;
  const accessKeyId = keys ? (b.accessKeyId || prev?.access_key_id) : null;
  if (keys && (!accessKeyId || !secretEnc)) throw Object.assign(new Error('Access key ID and secret access key are required.'), { status: 400 });
  const id = existingId || crypto.randomUUID();
  const vals = [id, owner.id, b.name.trim(), b.accountId || (b.roleArn ? b.roleArn.split(':')[4] : null), b.authType, b.authType === 'profile' ? b.profile : null,
    accessKeyId, secretEnc, tokenEnc, b.roleArn || null, effectiveExternalId(b, owner),
    JSON.stringify(b.regions), b.clusters?.length ? JSON.stringify(b.clusters) : null, b.enabled === false ? 0 : 1, prev?.created_at || now, now,
    JSON.stringify(cleanNetwork(b.network ?? (prev?.network ? JSON.parse(prev.network) : {})))];
  await db.run(`INSERT INTO aws_accounts (id, owner_id, name, account_id, auth_type, profile, access_key_id, secret_enc, session_token_enc, role_arn, external_id, regions, clusters, enabled, created_at, updated_at, network)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
    ON CONFLICT (id) DO UPDATE SET name=excluded.name, account_id=excluded.account_id, auth_type=excluded.auth_type, profile=excluded.profile,
      access_key_id=excluded.access_key_id, secret_enc=excluded.secret_enc, session_token_enc=excluded.session_token_enc, role_arn=excluded.role_arn,
      external_id=excluded.external_id, regions=excluded.regions, clusters=excluded.clusters, enabled=excluded.enabled, updated_at=excluded.updated_at, network=excluded.network`, vals);
  return id;
}

export async function deleteAccount(owner, id) {
  await db.run('DELETE FROM aws_accounts WHERE id = $1 AND owner_id = $2', [id, owner.id]);
}

/** Turn a not-yet-saved form into an account object (for "Test connection"). */
export async function draftAccount(owner, b, existingId) {
  let prev = null;
  if (existingId) prev = (await listAccounts(owner, { includeDisabled: true })).find((a) => a.id === existingId);
  return {
    id: existingId || `draft:${owner.id}`, source: 'draft', ownerId: owner.id, name: b.name || 'draft', accountId: b.accountId || '', authType: b.authType,
    profile: b.profile, accessKeyId: b.accessKeyId || prev?.accessKeyId, secretAccessKey: b.secretAccessKey || prev?.secretAccessKey,
    sessionToken: b.sessionToken || (b.clearSessionToken ? undefined : prev?.sessionToken),
    roleArn: b.roleArn || '', externalId: effectiveExternalId(b, owner) || undefined,
    regions: b.regions?.length ? b.regions : ['us-east-1'], clusters: b.clusters?.length ? b.clusters : null,
    network: b.network || prev?.network || {},
  };
}
