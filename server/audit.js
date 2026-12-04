// Audit trail: one JSON line to stdout (ship to CloudWatch) and a row in the database.
// `user` may be a user object ({ id, email }) or a plain string.
import { db } from './db.js';

export function audit(entry) {
  const ts = new Date().toISOString();
  const { event, user, cluster, ...rest } = entry;
  const email = typeof user === 'object' && user ? user.email : user;
  const userId = typeof user === 'object' && user ? user.id : null;
  console.log(JSON.stringify({ ts, audit: true, event, user: email, cluster, ...rest }));
  if (db.dialect) {
    db.run('INSERT INTO audit_log (ts, user_name, user_id, event, cluster_id, detail) VALUES ($1,$2,$3,$4,$5,$6)',
      [ts, email || null, userId, event, cluster || null, JSON.stringify(rest)]).catch(() => {});
  }
}

const emailOf = (u) => (typeof u === 'object' && u ? u.email : u) || '';
const list = (v) => (v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const allowed = (envName, user) => { const a = list(process.env[envName]); return !a.length || a.includes(emailOf(user).toLowerCase()); };

/** Pod shell. READ_ONLY disables it; EXEC_ALLOWED_USERS restricts it. */
export function canExec(cfg, user) {
  return !cfg.settings.readOnly && allowed('EXEC_ALLOWED_USERS', user);
}
/** Create / edit / delete / scale. READ_ONLY or WRITE_ENABLED=false disables; WRITE_ALLOWED_USERS restricts. */
export function canWrite(cfg, user) {
  return !cfg.settings.readOnly && process.env.WRITE_ENABLED !== 'false' && allowed('WRITE_ALLOWED_USERS', user);
}
/** Showing secret values (Kubernetes Secrets and Secrets Manager). REVEAL_SECRETS=false disables. */
export function canReveal(cfg, user) {
  return process.env.REVEAL_SECRETS !== 'false' && allowed('REVEAL_ALLOWED_USERS', user);
}
