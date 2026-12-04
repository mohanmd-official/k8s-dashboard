// Storage layer. Default: a local SQLite file (data/eks-lens.db) using Node's built-in
// node:sqlite, so there is nothing to install. Set DATABASE_URL=postgres://... to use
// PostgreSQL instead; the schema and queries are written to run unchanged on both.
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS accounts (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     account_id TEXT,
     auth_type TEXT NOT NULL,            -- keys | profile | default
     profile TEXT,
     access_key_id TEXT,
     secret_enc TEXT,                    -- AES-256-GCM encrypted secret access key
     session_token_enc TEXT,
     role_arn TEXT,                      -- optional role to assume after signing in
     external_id TEXT,
     regions TEXT NOT NULL,              -- JSON array, or ["all"]
     clusters TEXT,                      -- JSON array or NULL (auto-discover)
     enabled INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS price_cache (
     price_key TEXT PRIMARY KEY,         -- od:<region>:<type> | spot:<az>:<type>
     price REAL NOT NULL,
     source TEXT NOT NULL,
     fetched_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cost_snapshots (
     ts TEXT NOT NULL,                   -- hour bucket, ISO UTC
     cluster_id TEXT NOT NULL,
     namespace TEXT NOT NULL,
     hourly REAL NOT NULL,
     cpu_req REAL, cpu_used REAL, mem_req_gib REAL, mem_used_gib REAL,
     pods INTEGER,
     PRIMARY KEY (ts, cluster_id, namespace))`,
  `CREATE TABLE IF NOT EXISTS audit_log (
     ts TEXT NOT NULL,
     user_name TEXT,
     event TEXT NOT NULL,
     cluster_id TEXT,
     detail TEXT)`,
  `CREATE INDEX IF NOT EXISTS audit_ts ON audit_log (ts)`,
  // ---- v0.3: users, sessions, per-user AWS accounts
  `CREATE TABLE IF NOT EXISTS users (
     id TEXT PRIMARY KEY,
     email TEXT NOT NULL UNIQUE,
     name TEXT,
     password_hash TEXT NOT NULL,        -- scrypt
     role TEXT NOT NULL DEFAULT 'member', -- admin | member
     status TEXT NOT NULL DEFAULT 'pending', -- active | pending | disabled
     external_id TEXT NOT NULL,          -- this user's External ID for cross-account roles
     created_at TEXT NOT NULL,
     last_login_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,        -- sha256 of the cookie value
     user_id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     last_seen_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     ip TEXT, user_agent TEXT)`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)`,
  `CREATE TABLE IF NOT EXISTS aws_accounts (
     id TEXT PRIMARY KEY,
     owner_id TEXT,                      -- users.id; NULL only for rows migrated before the first admin exists
     name TEXT NOT NULL,
     account_id TEXT,
     auth_type TEXT NOT NULL,            -- role | keys | profile | default
     profile TEXT,
     access_key_id TEXT,
     secret_enc TEXT,
     session_token_enc TEXT,
     role_arn TEXT,
     external_id TEXT,
     regions TEXT NOT NULL,
     clusters TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (owner_id, name))`,
  `CREATE INDEX IF NOT EXISTS aws_accounts_owner ON aws_accounts (owner_id)`,
  `CREATE TABLE IF NOT EXISTS app_settings (
     key TEXT PRIMARY KEY,
     value TEXT,
     updated_at TEXT NOT NULL)`,
];

// Columns added after a table first shipped. "duplicate column" errors are ignored.
const ADD_COLUMNS = [
  'ALTER TABLE audit_log ADD COLUMN user_id TEXT',
  'ALTER TABLE aws_accounts ADD COLUMN network TEXT',   // per-cluster route: { clusterName: auto|public|ssm }
];

let impl = null;

async function openPostgres(url) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  return {
    dialect: 'postgres',
    async all(sql, params = []) { return (await pool.query(sql, params)).rows; },
    async run(sql, params = []) { await pool.query(sql, params); },
  };
}

async function openSqlite(file) {
  // node:sqlite prints an ExperimentalWarning on load; silence only that one.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...a));
  const { DatabaseSync } = await import('node:sqlite');
  process.emitWarning = emit;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  const toQ = (sql) => sql.replace(/\$\d+/g, '?');
  const plain = (r) => ({ ...r });
  const nul = (v) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v);
  return {
    dialect: 'sqlite',
    file,
    async all(sql, params = []) { return db.prepare(toQ(sql)).all(...params.map(nul)).map(plain); },
    async run(sql, params = []) { db.prepare(toQ(sql)).run(...params.map(nul)); },
  };
}

export async function initDb() {
  const url = process.env.DATABASE_URL;
  impl = url && /^postgres(ql)?:/.test(url)
    ? await openPostgres(url)
    : await openSqlite(process.env.SQLITE_FILE || path.resolve('data/eks-lens.db'));
  for (const s of SCHEMA) await impl.run(s);
  for (const s of ADD_COLUMNS) { try { await impl.run(s); } catch { /* already there */ } }
  // v0.2 -> v0.3: copy accounts added in the UI into the per-user table (owner set when the first admin signs up)
  try {
    const old = await impl.all('SELECT COUNT(*) AS n FROM accounts');
    const now = await impl.all('SELECT COUNT(*) AS n FROM aws_accounts');
    if (Number(old[0].n) > 0 && Number(now[0].n) === 0) {
      await impl.run(`INSERT INTO aws_accounts (id, owner_id, name, account_id, auth_type, profile, access_key_id, secret_enc, session_token_enc, role_arn, external_id, regions, clusters, enabled, created_at, updated_at)
        SELECT id, NULL, name, account_id, auth_type, profile, access_key_id, secret_enc, session_token_enc, role_arn, external_id, regions, clusters, enabled, created_at, updated_at FROM accounts`);
      console.log(`[db] migrated ${old[0].n} account(s) from v0.2; they will belong to the first admin`);
    }
  } catch (e) { console.warn('[db] migration skipped:', e.message); }
  return impl;
}

export const db = {
  all: (sql, params) => impl.all(sql, params),
  run: (sql, params) => impl.run(sql, params),
  get dialect() { return impl?.dialect; },
  get file() { return impl?.file; },
};

// Small key/value store for server-wide settings (e.g. the EKS Lens identity).
export async function getSetting(key) {
  return (await db.all('SELECT value FROM app_settings WHERE key = $1', [key]))[0]?.value ?? null;
}
export async function setSetting(key, value) {
  if (value == null) return db.run('DELETE FROM app_settings WHERE key = $1', [key]);
  await db.run(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [key, value, new Date().toISOString()]);
}
