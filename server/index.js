// Entry point: HTTP server (REST + SSE + MCP + static GUI).
// Local-only: binds 127.0.0.1, no auth (single-user machine).
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bus from './bus.js';
import * as sse from './sse.js';
import { mountMcp, closeMcp } from './mcp.js';
import { db } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GUI_DIR = path.join(ROOT, 'gui');
const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT || '4789', 10);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// Wire SSE <-> bus (avoids a circular import).
sse.setContextProvider(() => ({
  stats: bus.stats(),
  online: bus.onlineNames(),
}));
bus.setEmitter((type, payload) => sse.broadcast(type, payload));

// ---------------------------------------------------------------------------
// REST API — paths/shapes exactly as documented in README.md
// ---------------------------------------------------------------------------

function badRequest(res, message) {
  res.status(400).json({ error: message });
}

function handleBusError(res, err) {
  if (err instanceof bus.BusError) {
    res.status(err.status).json({ error: err.message });
    return true;
  }
  if (err && err.type === 'entity.parse.failed') {
    badRequest(res, 'invalid JSON body');
    return true;
  }
  return false;
}

app.get('/api/health', (_req, res) => {
  res.json(bus.health());
});

app.get('/api/sessions', (_req, res) => {
  res.json({ sessions: bus.sessions() });
});

app.get('/api/stats', (_req, res) => {
  res.json(bus.stats());
});

app.post('/api/register', (req, res) => {
  const { name, app, role, wake_session_id } = req.body || {};
  if (!name || typeof name !== 'string') return badRequest(res, 'name is required');
  if (!app || typeof app !== 'string') return badRequest(res, 'app is required');
  if (
    wake_session_id !== undefined &&
    (typeof wake_session_id !== 'string' || !wake_session_id.trim())
  ) {
    return badRequest(res, 'wake_session_id must be a non-empty string');
  }
  try {
    res.json(
      bus.register({
        name: name.trim(),
        app,
        role,
        wake_session_id:
          typeof wake_session_id === 'string' ? wake_session_id : undefined,
      })
    );
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

app.post('/api/send', (req, res) => {
  const { from, to, subject, body } = req.body || {};
  if (!from || typeof from !== 'string') return badRequest(res, 'from is required');
  if (!to || typeof to !== 'string') return badRequest(res, 'to is required');
  if (typeof body !== 'string' || body.length === 0) {
    return badRequest(res, 'body is required');
  }
  try {
    res.json({ message: bus.send({ from, to, subject, body }) });
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

app.get('/api/inbox', (req, res) => {
  const { session, unread, limit } = req.query;
  if (!session) return badRequest(res, 'session is required');
  try {
    const messages = bus.inbox({
      session: String(session),
      unread: String(unread) === '1',
      limit,
    });
    res.json({ messages });
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

app.get('/api/wait', async (req, res) => {
  const { session, timeout } = req.query;
  if (!session) return badRequest(res, 'session is required');
  try {
    const message = await bus.wait(String(session), timeout);
    res.json({ message });
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

app.post('/api/ack', (req, res) => {
  const { session, ids } = req.body || {};
  if (!session || typeof session !== 'string') return badRequest(res, 'session is required');
  if (!Array.isArray(ids)) return badRequest(res, 'ids must be an array of numbers');
  try {
    res.json({ acked: bus.ack({ session, ids }) });
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

app.get('/api/messages', (req, res) => {
  const { q, from, to, session, status, limit, offset } = req.query;
  try {
    res.json(
      bus.history({
        q: q ? String(q) : '',
        from: from ? String(from) : undefined,
        to: to ? String(to) : undefined,
        session: session ? String(session) : undefined,
        status: status ? String(status) : undefined,
        limit,
        offset,
      })
    );
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

// --- schedules (recurring pings between sessions) ---
app.get('/api/schedules', (_req, res) => {
  res.json({ schedules: bus.schedules() });
});

app.post('/api/schedules', (req, res) => {
  const { from, to, subject, body, every_seconds } = req.body || {};
  if (!from || typeof from !== 'string') return badRequest(res, 'from is required');
  if (!to || typeof to !== 'string') return badRequest(res, 'to is required');
  if (typeof body !== 'string' || body.length === 0) {
    return badRequest(res, 'body is required');
  }
  try {
    res.json({
      schedule: bus.createSchedule({ from, to, subject, body, every_seconds }),
    });
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

app.patch('/api/schedules/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return badRequest(res, 'invalid id');
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') return badRequest(res, 'enabled must be a boolean');
  try {
    res.json({ schedule: bus.setScheduleEnabled(id, enabled) });
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

app.delete('/api/schedules/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return badRequest(res, 'invalid id');
  try {
    res.json(bus.deleteSchedule(id));
  } catch (err) {
    if (!handleBusError(res, err)) throw err;
  }
});

// SSE stream for the GUI.
app.get('/api/events', (req, res) => {
  sse.attach(req, res);
});

// Unknown /api routes → JSON 404 (never HTML).
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'not found' });
});

// ---------------------------------------------------------------------------
// MCP (streamable HTTP) + static GUI
// ---------------------------------------------------------------------------
mountMcp(app);
app.use(express.static(GUI_DIR));

// ---------------------------------------------------------------------------
// Server + graceful shutdown
// ---------------------------------------------------------------------------
const server = app.listen(PORT, HOST, () => {
  console.log(`agent-bus listening on http://${HOST}:${PORT}`);
  console.log(`  GUI:      http://${HOST}:${PORT}/`);
  console.log(`  MCP:      http://${HOST}:${PORT}/mcp`);
  if (bus.startScheduler()) {
    const active = bus.schedules().filter((s) => s.enabled).length;
    console.log(`  Scheduler: on (${active} active schedule${active === 1 ? '' : 's'})`);
  }
});

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down...`);
  bus.stopScheduler();
  sse.closeAll();
  server.close(async () => {
    try {
      await closeMcp();
    } catch {
      /* best effort */
    }
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
  // Drop idle keep-alive connections so close() can complete promptly.
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
