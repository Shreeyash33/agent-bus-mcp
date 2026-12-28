// SSE hub: manages connected GUI clients and pushes live events.
// Event data is always JSON { type, ... }; the SSE `event:` field mirrors type.
import { stats, onlineNames } from './bus.js';

const HEARTBEAT_MS = 15_000;

const clients = new Set();
let heartbeat = null;
// Provider injected by index.js so bus <-> sse stay free of import cycles
// (bus already needs broadcast() for outgoing messages).
let contextProvider = () => ({ stats: {}, online: [] });

export function setContextProvider(fn) {
  if (typeof fn === 'function') contextProvider = fn;
}

function writeEvent(res, type, payload) {
  const data = JSON.stringify({ type, ...payload });
  try {
    res.write(`event: ${type}\ndata: ${data}\n\n`);
    return true;
  } catch {
    return false;
  }
}

/** Broadcast an event { type, ...payload } to every connected client. */
export function broadcast(type, payload = {}) {
  for (const res of [...clients]) {
    if (!writeEvent(res, type, payload)) {
      clients.delete(res);
      try { res.end(); } catch { /* already closed */ }
    }
  }
}

/** Attach an express response to the hub (GET /api/events). */
export function attach(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // Suggest a fast client-side reconnect; the client must auto-reconnect.
  res.write('retry: 3000\n\n');

  const { stats: s } = contextProvider();
  writeEvent(res, 'hello', { stats: s });

  clients.add(res);
  ensureHeartbeat();

  const remove = () => {
    if (clients.delete(res)) {
      if (clients.size === 0) stopHeartbeat();
    }
  };
  req.on('close', remove);
  res.on('close', remove);
  res.on('error', remove);
}

function ensureHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    if (clients.size === 0) return stopHeartbeat();
    const { stats: s, online } = contextProvider();
    broadcast('status', { stats: s, online });
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
}

function stopHeartbeat() {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

/** Graceful shutdown: end all client streams. */
export function closeAll() {
  stopHeartbeat();
  for (const res of [...clients]) {
    clients.delete(res);
    try { res.end(); } catch { /* already closed */ }
  }
}

export function clientCount() {
  return clients.size;
}
