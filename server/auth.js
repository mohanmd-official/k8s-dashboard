// Login, sessions and users.
// - Passwords: scrypt (N=16384, r=8, p=1) with a random 16-byte salt.
// - Sessions: random 32-byte token in an HttpOnly cookie; only its SHA-256 is stored.
//   Valid 7 days, ends after 12 hours without activity.
// - The first account created becomes an active admin. After that, SIGNUP_MODE decides:
//   approval (default: new users wait for an admin), open, or closed (admins invite).
import crypto from 'node:crypto';
import { db } from './db.js';

export const COOKIE = 'eksl_sid';
const SESSION_DAYS = 7;
const IDLE_HOURS = 12;
const signupMode = () => (['open', 'approval', 'closed'].includes(process.env.SIGNUP_MODE) ? process.env.SIGNUP_MODE : 'approval');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newExternalId = () => `eksl-${crypto.randomBytes(12).toString('hex')}`;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${salt.toString('base64')}$${key.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [algo, n, salt, key] = stored.split('$');
    if (algo !== 'scrypt') return false;
    const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), 64, { N: Number(n), r: 8, p: 1 });
    return crypto.timingSafeEqual(got, Buffer.from(key, 'base64'));
  } catch { return false; }
}
// Compare against a fixed hash when the user does not exist, so timing does not reveal valid emails.
const DUMMY = hashPassword(crypto.randomBytes(16).toString('hex'));

const err = (status, message) => Object.assign(new Error(message), { status });
const cleanEmail = (e) => String(e || '').trim().toLowerCase();
const publicUser = (u) => u && ({ id: u.id, email: u.email, name: u.name || u.email.split('@')[0], role: u.role, status: u.status, externalId: u.external_id, createdAt: u.created_at, lastLoginAt: u.last_login_at });

// ---------------------------------------------------------------- rate limit (per IP + email)
const attempts = new Map();
function rateLimit(key) {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < 15 * 60_000);
  if (a.length >= 10) throw err(429, 'Too many attempts. Wait 15 minutes and try again.');
  a.push(now); attempts.set(key, a);
}

// ---------------------------------------------------------------- users
export async function userCount() {
  return Number((await db.all('SELECT COUNT(*) AS n FROM users'))[0].n);
}

export async function signup({ email, password, name }) {
  email = cleanEmail(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw err(400, 'Enter a valid email address.');
  if (!password || password.length < 10) throw err(400, 'Use a password of at least 10 characters.');
  const first = (await userCount()) === 0;
  const mode = signupMode();
  if (!first && mode === 'closed') throw err(403, 'Sign-up is closed. Ask an administrator to create your account.');
  if ((await db.all('SELECT id FROM users WHERE email = $1', [email])).length) throw err(409, 'An account with this email already exists. Sign in instead.');
  const user = {
    id: crypto.randomUUID(), email, name: String(name || '').trim().slice(0, 80) || null,
    role: first ? 'admin' : 'member', status: first || mode === 'open' ? 'active' : 'pending',
  };
  await db.run('INSERT INTO users (id, email, name, password_hash, role, status, external_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [user.id, email, user.name, hashPassword(password), user.role, user.status, newExternalId(), new Date().toISOString()]);
  if (first) {
    // Accounts that existed before v0.3 (no owner) now belong to the first admin.
    await db.run('UPDATE aws_accounts SET owner_id = $1 WHERE owner_id IS NULL', [user.id]);
  }
  return { user: publicUser((await db.all('SELECT * FROM users WHERE id = $1', [user.id]))[0]), first };
}

export async function adminCreateUser({ email, password, name, role }) {
  email = cleanEmail(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw err(400, 'Enter a valid email address.');
  if (!password || password.length < 10) throw err(400, 'Temporary password must be at least 10 characters.');
  if ((await db.all('SELECT id FROM users WHERE email = $1', [email])).length) throw err(409, 'That email already has an account.');
  const id = crypto.randomUUID();
  await db.run('INSERT INTO users (id, email, name, password_hash, role, status, external_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, email, name || null, hashPassword(password), role === 'admin' ? 'admin' : 'member', 'active', newExternalId(), new Date().toISOString()]);
  return publicUser((await db.all('SELECT * FROM users WHERE id = $1', [id]))[0]);
}

export async function login({ email, password }, meta) {
  email = cleanEmail(email);
  rateLimit(`${meta.ip}|${email}`);
  const u = (await db.all('SELECT * FROM users WHERE email = $1', [email]))[0];
  const ok = verifyPassword(String(password || ''), u?.password_hash || DUMMY);
  if (!u || !ok) throw err(401, 'Email or password is incorrect.');
  if (u.status === 'pending') throw err(403, 'Your account is waiting for an administrator to approve it.');
  if (u.status === 'disabled') throw err(403, 'Your account has been disabled. Contact an administrator.');
  const token = crypto.randomBytes(32).toString('base64url');
  const now = new Date();
  await db.run('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [sha256(token), u.id, now.toISOString(), now.toISOString(), new Date(now.getTime() + SESSION_DAYS * 86400_000).toISOString(), meta.ip || null, (meta.ua || '').slice(0, 200)]);
  await db.run('UPDATE users SET last_login_at = $1 WHERE id = $2', [now.toISOString(), u.id]);
  return { token, user: publicUser(u) };
}

export async function logout(token) {
  if (token) await db.run('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

const sessionCache = new Map(); // token hash -> { user, at }
export async function userFromToken(token) {
  if (!token) return null;
  const h = sha256(token);
  const hit = sessionCache.get(h);
  if (hit && Date.now() - hit.at < 30_000) return hit.user;
  const row = (await db.all(`SELECT s.expires_at, s.last_seen_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1`, [h]))[0];
  const now = Date.now();
  if (!row || row.status !== 'active' || new Date(row.expires_at).getTime() < now || now - new Date(row.last_seen_at).getTime() > IDLE_HOURS * 3600_000) {
    sessionCache.delete(h);
    if (row) await db.run('DELETE FROM sessions WHERE token_hash = $1', [h]);
    return null;
  }
  if (now - new Date(row.last_seen_at).getTime() > 5 * 60_000) await db.run('UPDATE sessions SET last_seen_at = $1 WHERE token_hash = $2', [new Date().toISOString(), h]);
  const user = publicUser(row);
  sessionCache.set(h, { user, at: now });
  return user;
}
export function forgetSessionsCache() { sessionCache.clear(); }

export async function listUsers() {
  return (await db.all('SELECT * FROM users ORDER BY created_at')).map(publicUser);
}

export async function updateUser(actor, id, { status, role }) {
  const u = (await db.all('SELECT * FROM users WHERE id = $1', [id]))[0];
  if (!u) throw err(404, 'User not found.');
  if (id === actor.id && (status === 'disabled' || role === 'member')) throw err(400, 'You cannot disable or demote yourself.');
  if (status && !['active', 'pending', 'disabled'].includes(status)) throw err(400, 'Unknown status.');
  if (role && !['admin', 'member'].includes(role)) throw err(400, 'Unknown role.');
  if (u.role === 'admin' && (role === 'member' || status === 'disabled')) {
    const admins = Number((await db.all("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'"))[0].n);
    if (admins <= 1) throw err(400, 'Keep at least one active admin.');
  }
  if (status) await db.run('UPDATE users SET status = $1 WHERE id = $2', [status, id]);
  if (role) await db.run('UPDATE users SET role = $1 WHERE id = $2', [role, id]);
  if (status === 'disabled') await db.run('DELETE FROM sessions WHERE user_id = $1', [id]);
  forgetSessionsCache();
  return publicUser((await db.all('SELECT * FROM users WHERE id = $1', [id]))[0]);
}

export async function changePassword(user, { current, next }) {
  const u = (await db.all('SELECT * FROM users WHERE id = $1', [user.id]))[0];
  if (!verifyPassword(String(current || ''), u.password_hash)) throw err(400, 'Current password is incorrect.');
  if (!next || next.length < 10) throw err(400, 'Use a new password of at least 10 characters.');
  await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(next), user.id]);
  await db.run('DELETE FROM sessions WHERE user_id = $1', [user.id]);
  forgetSessionsCache();
}

export async function resetPassword(id, next) {
  if (!next || next.length < 10) throw err(400, 'Temporary password must be at least 10 characters.');
  await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(next), id]);
  await db.run('DELETE FROM sessions WHERE user_id = $1', [id]);
  forgetSessionsCache();
}

export async function regenerateExternalId(user) {
  const ext = newExternalId();
  await db.run('UPDATE users SET external_id = $1 WHERE id = $2', [ext, user.id]);
  forgetSessionsCache();
  return ext;
}

export async function purgeExpiredSessions() {
  await db.run('DELETE FROM sessions WHERE expires_at < $1', [new Date().toISOString()]).catch(() => {});
}

// ---------------------------------------------------------------- cookies
export function readCookie(req, name = COOKIE) {
  const m = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
export function cookieHeader(token, req, clear = false) {
  const secure = process.env.COOKIE_SECURE === 'true' || (process.env.COOKIE_SECURE !== 'false' && (req.secure || req.headers['x-forwarded-proto'] === 'https'));
  return `${COOKIE}=${clear ? '' : encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${clear ? 0 : SESSION_DAYS * 86400}`;
}
export { signupMode };
