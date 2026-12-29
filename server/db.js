// SQLite layer (better-sqlite3): schema creation, migrations, prepared statements.
// DB file lives at data/agent-bus.db (data/ created if missing).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
// Allow a temp/alternate DB (e.g. for test runs) via AGENT_BUS_DB_PATH.
export const DB_PATH = process.env.AGENT_BUS_DB_PATH || path.join(DATA_DIR, 'agent-bus.db');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ---------------------------------------------------------------------------
// Schema / migrations (CREATE TABLE IF NOT EXISTS — additive only, never
// destructive; existing user data is preserved).
// ---------------------------------------------------------------------------
db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT UNIQUE NOT NULL,
  app        TEXT NOT NULL DEFAULT 'other',
  role       TEXT,
  last_seen  TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid         TEXT UNIQUE NOT NULL,
  from_session TEXT NOT NULL,
  from_app     TEXT NOT NULL DEFAULT 'other',
  to_session   TEXT NOT NULL,
  subject      TEXT,
  body         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  read_at      TEXT,
  acked_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_messages_to_session ON messages(to_session);
CREATE INDEX IF NOT EXISTS idx_messages_from_session ON messages(from_session);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);

CREATE TABLE IF NOT EXISTS schedules (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  from_session  TEXT NOT NULL,
  to_session    TEXT NOT NULL,
  subject       TEXT,
  body          TEXT NOT NULL,
  interval_s    INTEGER NOT NULL,
  next_at       TEXT NOT NULL,
  last_fired_at TEXT,
  fire_count    INTEGER NOT NULL DEFAULT 0,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_at);
`);

// Additive migration: wake columns on sessions (PRAGMA-guarded so re-runs are
// safe; never drops or recreates a table, existing data is preserved).
const sessionColumns = db
  .prepare('PRAGMA table_info(sessions)')
  .all()
  .map((c) => c.name);
if (!sessionColumns.includes('wake_type')) {
  db.exec('ALTER TABLE sessions ADD COLUMN wake_type TEXT');
}
if (!sessionColumns.includes('wake_ref')) {
  db.exec('ALTER TABLE sessions ADD COLUMN wake_ref TEXT');
}

// ---------------------------------------------------------------------------
// Prepared statements
// ---------------------------------------------------------------------------
const stmts = {
  insertSession: db.prepare(
    `INSERT INTO sessions (name, app, role, last_seen, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       app       = excluded.app,
       role      = COALESCE(excluded.role, sessions.role),
       last_seen = excluded.last_seen`
  ),
  getSessionByName: db.prepare(`SELECT * FROM sessions WHERE name = ?`),
  touchSession: db.prepare(`UPDATE sessions SET last_seen = ? WHERE name = ?`),
  setWake: db.prepare(`UPDATE sessions SET wake_type = ?, wake_ref = ? WHERE name = ?`),
  allSessions: db.prepare(`SELECT * FROM sessions ORDER BY last_seen DESC, id ASC`),

  insertMessage: db.prepare(
    `INSERT INTO messages (uuid, from_session, from_app, to_session, subject, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ),
  getMessageById: db.prepare(`SELECT * FROM messages WHERE id = ?`),
  maxIdToSession: db.prepare(
    `SELECT MAX(id) AS max_id FROM messages WHERE to_session = ?`
  ),
  newerMessageToSession: db.prepare(
    `SELECT * FROM messages WHERE to_session = ? AND id > ? ORDER BY id ASC LIMIT 1`
  ),

  inboxAll: db.prepare(
    `SELECT * FROM messages WHERE to_session = ? ORDER BY id DESC LIMIT ?`
  ),
  inboxUnread: db.prepare(
    `SELECT * FROM messages WHERE to_session = ? AND read_at IS NULL ORDER BY id DESC LIMIT ?`
  ),
  markReadByIds: db.prepare(
    `UPDATE messages SET read_at = ? WHERE read_at IS NULL AND id IN (SELECT value FROM json_each(?))`
  ),

  ackByIds: db.prepare(
    `UPDATE messages SET acked_at = ?, read_at = COALESCE(read_at, ?)
     WHERE to_session = ? AND id IN (SELECT value FROM json_each(?))`
  ),

  sessionsTotal: db.prepare(`SELECT COUNT(*) AS n FROM sessions`),
  messagesTotal: db.prepare(`SELECT COUNT(*) AS n FROM messages`),
  statusCounts: db.prepare(
    `SELECT
       SUM(CASE WHEN read_at IS NULL AND acked_at IS NULL THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN read_at IS NOT NULL AND acked_at IS NULL THEN 1 ELSE 0 END) AS read,
       SUM(CASE WHEN acked_at IS NOT NULL THEN 1 ELSE 0 END) AS acked
     FROM messages`
  ),
  messagesByApp: db.prepare(
    `SELECT from_app AS app, COUNT(*) AS n FROM messages GROUP BY from_app`
  ),

  // schedules (periodic progress pings)
  insertSchedule: db.prepare(
    `INSERT INTO schedules (from_session, to_session, subject, body, interval_s, next_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ),
  allSchedules: db.prepare(`SELECT * FROM schedules ORDER BY id ASC`),
  getScheduleById: db.prepare(`SELECT * FROM schedules WHERE id = ?`),
  dueSchedules: db.prepare(
    `SELECT * FROM schedules
      WHERE enabled = 1 AND next_at <= ?
      ORDER BY next_at ASC, id ASC`
  ),
  scheduleFired: db.prepare(
    `UPDATE schedules
        SET last_fired_at = ?, next_at = ?, fire_count = fire_count + 1
      WHERE id = ?`
  ),
  setScheduleEnabled: db.prepare(`UPDATE schedules SET enabled = ? WHERE id = ?`),
  deleteScheduleById: db.prepare(`DELETE FROM schedules WHERE id = ?`),
};

// History query: builds WHERE clause + params from optional filters.
function buildHistoryFilters({ q, from, to, session, status }) {
  const where = [];
  const params = [];
  if (q) {
    const escaped = `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(subject LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')`);
    params.push(escaped, escaped);
  }
  if (from) {
    where.push(`from_session = ?`);
    params.push(from);
  }
  if (to) {
    where.push(`to_session = ?`);
    params.push(to);
  }
  if (session) {
    where.push(`(from_session = ? OR to_session = ?)`);
    params.push(session, session);
  }
  if (status === 'pending') {
    where.push(`read_at IS NULL AND acked_at IS NULL`);
  } else if (status === 'read') {
    where.push(`read_at IS NOT NULL AND acked_at IS NULL`);
  } else if (status === 'acked') {
    where.push(`acked_at IS NOT NULL`);
  }
  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

// History query: better-sqlite3 requires a fixed statement text, so the
// filtered statements are prepared per filter-shape (small, local, cheap).
const historyCache = new Map();

function historyStatements(where) {
  let s = historyCache.get(where);
  if (!s) {
    s = {
      list: db.prepare(
        `SELECT * FROM messages ${where} ORDER BY id DESC LIMIT ? OFFSET ?`
      ),
      count: db.prepare(`SELECT COUNT(*) AS n FROM messages ${where}`),
    };
    historyCache.set(where, s);
  }
  return s;
}

function historyQuery(filters, limit, offset) {
  const { where, params } = buildHistoryFilters(filters);
  const s = historyStatements(where);
  const messages = s.list.all(...params, limit, offset);
  const total = s.count.get(...params).n;
  return { messages, total };
}

export { db, stmts, buildHistoryFilters, historyQuery };
