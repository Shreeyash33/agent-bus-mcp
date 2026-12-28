// Core bus logic: register / send / inbox / wait / ack / history / stats.
// Timestamps are ISO-8601 UTC. Online = last_seen within 60s.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, stmts, historyQuery } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const ONLINE_WINDOW_MS = 60_000;
const WAIT_POLL_MS = 500;
const WAIT_MAX_S = 60;

const pkg = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')
);
export const VERSION = pkg.version || '0.0.0';

function now() {
  return new Date().toISOString();
}

// SSE is wired in by index.js to avoid a circular import.
let emitter = () => {};
export function setEmitter(fn) {
  emitter = typeof fn === 'function' ? fn : () => {};
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------
function onlineFlag(row) {
  if (!row || !row.last_seen) return 0;
  const t = Date.parse(row.last_seen);
  if (Number.isNaN(t)) return 0;
  return Date.now() - t <= ONLINE_WINDOW_MS ? 1 : 0;
}

function serializeSession(row) {
  return {
    id: row.id,
    name: row.name,
    app: row.app,
    role: row.role ?? '',
    online: onlineFlag(row),
    last_seen: row.last_seen,
    created_at: row.created_at,
  };
}

function statusOf(row) {
  if (row.acked_at) return 'acked';
  if (row.read_at) return 'read';
  return 'pending';
}

function serializeMessage(row) {
  return {
    id: row.id,
    uuid: row.uuid,
    from_session: row.from_session,
    from_app: row.from_app,
    to_session: row.to_session,
    subject: row.subject ?? null,
    body: row.body,
    created_at: row.created_at,
    read_at: row.read_at ?? null,
    acked_at: row.acked_at ?? null,
    status: statusOf(row),
  };
}

// ---------------------------------------------------------------------------
// Errors (mapped to HTTP statuses by the routes)
// ---------------------------------------------------------------------------
export class BusError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// register: upsert by name, refresh last_seen
// ---------------------------------------------------------------------------
export function register({ name, app, role }) {
  const n = String(name ?? '').trim();
  if (!n) throw new BusError(400, 'name is required');
  const a = String(app ?? '').trim() || 'other';
  const ts = now();
  stmts.insertSession.run(n, a, role ?? null, ts, ts);
  const row = stmts.getSessionByName.get(n);
  const session = serializeSession(row);
  emitter('session', { session });
  return session;
}

function touch(name) {
  stmts.touchSession.run(now(), name);
}

// ---------------------------------------------------------------------------
// send: validate `to` exists (404 otherwise), store with uuid, broadcast
// ---------------------------------------------------------------------------
export function send({ from, to, subject, body }) {
  const target = stmts.getSessionByName.get(to);
  if (!target) {
    throw new BusError(404, `unknown session: ${to}`);
  }
  const sender = stmts.getSessionByName.get(from);
  const fromApp = sender ? sender.app : 'other';
  const uuid = crypto.randomUUID();
  const ts = now();
  const info = stmts.insertMessage.run(
    uuid,
    from,
    fromApp,
    to,
    subject ?? null,
    body,
    ts
  );
  const row = stmts.getMessageById.get(info.lastInsertRowid);
  const message = serializeMessage(row);
  emitter('message', { message });
  return message;
}

// ---------------------------------------------------------------------------
// inbox: fetch messages for a session; mark fetched rows read unless unread=1
// ---------------------------------------------------------------------------
export function inbox({ session, unread = false, limit = 100 }) {
  const sess = stmts.getSessionByName.get(session);
  if (!sess) throw new BusError(404, `unknown session: ${session}`);
  const lim = clampInt(limit, 1, 500, 100);
  const rows = unread
    ? stmts.inboxUnread.all(session, lim)
    : stmts.inboxAll.all(session, lim);
  if (!unread && rows.length > 0) {
    const ts = now();
    const ids = JSON.stringify(rows.map((r) => r.id));
    stmts.markReadByIds.run(ts, ids);
    for (const r of rows) if (!r.read_at) r.read_at = ts;
  }
  touch(session);
  return rows.map(serializeMessage);
}

// ---------------------------------------------------------------------------
// wait: long-poll (<=60s) for a new message to the session.
// Polls the DB every ~500ms; refreshes last_seen while waiting.
// ---------------------------------------------------------------------------
export function wait(session, timeoutS = 30) {
  const sess = stmts.getSessionByName.get(session);
  if (!sess) return Promise.reject(new BusError(404, `unknown session: ${session}`));
  const timeout = clampInt(timeoutS, 0, WAIT_MAX_S, 30) * 1000;
  const startRow = stmts.maxIdToSession.get(session);
  let lastId = startRow && startRow.max_id != null ? startRow.max_id : 0;
  const deadline = Date.now() + timeout;
  touch(session);

  return new Promise((resolve) => {
    let timer = null;
    let ticks = 0;
    const finish = (message) => {
      if (timer) clearTimeout(timer);
      touch(session);
      resolve(message);
    };
    const poll = () => {
      const row = stmts.newerMessageToSession.get(session, lastId);
      if (row) return finish(serializeMessage(row));
      if (Date.now() >= deadline) return finish(null);
      // keep the session visibly online during long waits
      if (++ticks % 10 === 0) touch(session);
      timer = setTimeout(poll, WAIT_POLL_MS);
    };
    poll();
  });
}

// ---------------------------------------------------------------------------
// ack: mark messages read+acked for the target session
// ---------------------------------------------------------------------------
export function ack({ session, ids }) {
  const sess = stmts.getSessionByName.get(session);
  if (!sess) throw new BusError(404, `unknown session: ${session}`);
  if (!Array.isArray(ids)) throw new BusError(400, 'ids must be an array of numbers');
  const valid = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (valid.length === 0) return 0;
  const ts = now();
  const info = stmts.ackByIds.run(ts, ts, session, JSON.stringify(valid));
  return info.changes;
}

// ---------------------------------------------------------------------------
// history query (GUI): full-text-ish LIKE on subject+body + filters
// ---------------------------------------------------------------------------
export function history({
  q,
  from,
  to,
  session,
  status,
  limit = 50,
  offset = 0,
} = {}) {
  if (status && !['pending', 'read', 'acked'].includes(status)) {
    throw new BusError(400, `invalid status: ${status}`);
  }
  const lim = clampInt(limit, 1, 500, 50);
  const off = clampInt(offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const { messages, total } = historyQuery(
    { q: q || '', from, to, session, status },
    lim,
    off
  );
  return { messages: messages.map(serializeMessage), total };
}

// ---------------------------------------------------------------------------
// stats + sessions
// ---------------------------------------------------------------------------
export function sessions() {
  return stmts.allSessions.all().map(serializeSession);
}

export function stats() {
  const sessionsTotal = stmts.sessionsTotal.get().n;
  const cutoff = new Date(Date.now() - ONLINE_WINDOW_MS).toISOString();
  const sessionsOnline = stmts.sessionsOnline.get(cutoff).n;
  const messagesTotal = stmts.messagesTotal.get().n;
  const counts = stmts.statusCounts.get();
  const byApp = {};
  for (const row of stmts.messagesByApp.all()) {
    byApp[row.app] = row.n;
  }
  return {
    sessions_total: sessionsTotal,
    sessions_online: sessionsOnline,
    messages_total: messagesTotal,
    pending: counts.pending || 0,
    read: counts.read || 0,
    acked: counts.acked || 0,
    by_app: byApp,
  };
}

export function onlineNames() {
  const cutoff = new Date(Date.now() - ONLINE_WINDOW_MS).toISOString();
  return stmts.allSessions
    .all()
    .filter((r) => r.last_seen && r.last_seen >= cutoff)
    .map((r) => r.name);
}

export function health() {
  return {
    ok: true,
    uptime_s: Math.round(process.uptime()),
    sessions_online: stats().sessions_online,
    messages_total: stats().messages_total,
    version: VERSION,
  };
}

export function pendingCount(session) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages WHERE to_session = ? AND read_at IS NULL`
    )
    .get(session);
  return row.n;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
