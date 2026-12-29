// OpenCode wake: lets the daemon start a real turn in an OpenCode session when
// a bus message arrives for it (POST <base>/api/session/<id>/prompt).
//
// Base URL resolution:
//   1. OPENCODE_API_URL env var, if set.
//   2. Auto-discover: netstat -ano → PIDs LISTENING on 127.0.0.1, tasklist →
//      process names matching /opencode/i, then probe each candidate port with
//      GET /api/info (2s timeout); first JSON response containing a `urls`
//      array wins. Result cached 300s (including "not found").
//   3. Nothing found → null (wake skipped for that attempt, one warn line).
//
// Auth: Basic base64("opencode:" + password) from ~/.config/opencode/service.json.
// This module NEVER throws: every failure is caught and returned/logged.
// Kill switch: OPENCODE_WAKE=0 disables wake entirely.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DISCOVER_CACHE_MS = 300_000; // cache discovery (incl. "not found") 5 min
const PROBE_TIMEOUT_MS = 2_000; // GET /api/info probe
const WAKE_TIMEOUT_MS = 5_000; // prompt POST
const AUTH_FILE = path.join('.config', 'opencode', 'service.json');

// undefined = not probed yet, null = not found, string = base URL
let cachedBase;
let cachedAt = 0;
let inflight = null;

/** Wake enabled? OPENCODE_WAKE=0 is the kill switch. */
export function isEnabled() {
  return process.env.OPENCODE_WAKE !== '0';
}

/** Delivery mode for OpenCode wakes: 'queue' (default) or 'steer'. */
export function wakeMode() {
  const m = String(process.env.OPENCODE_WAKE_MODE || 'queue').toLowerCase();
  return m === 'steer' ? 'steer' : 'queue';
}

// --- discovery helpers ------------------------------------------------------

/** Parse `netstat -ano` output → [{ port, pid }] for 127.0.0.1 LISTENING rows. */
function parseListening(netstatOut) {
  const found = [];
  for (const line of String(netstatOut).split(/\r?\n/)) {
    if (!/\bLISTENING\b/i.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const m = /^127\.0\.0\.1:(\d+)$/.exec(cols[1]);
    if (!m) continue;
    const pid = cols[cols.length - 1];
    if (/^\d+$/.test(pid)) found.push({ port: m[1], pid });
  }
  return found;
}

/** Parse `tasklist /fo csv /nh` output → Map<pid, processName>. */
function processNames(tasklistOut) {
  const names = new Map();
  for (const line of String(tasklistOut).split(/\r?\n/)) {
    const m = /^\s*"([^"]*)","(\d+)"/.exec(line);
    if (m) names.set(m[2], m[1]);
  }
  return names;
}

async function probePort(port) {
  try {
    const auth = getAuth(); // /api/info may require auth; verified 200 with it
    const res = await fetch(`http://127.0.0.1:${port}/api/info`, {
      headers: auth ? { Authorization: auth } : undefined,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json && Array.isArray(json.urls) ? `http://127.0.0.1:${port}` : null;
  } catch {
    return null; // not the OpenCode service (or not reachable)
  }
}

async function discover() {
  let listening;
  try {
    listening = parseListening(
      execFileSync('netstat', ['-ano'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      })
    );
  } catch {
    return null;
  }
  if (listening.length === 0) return null;

  let names;
  try {
    names = processNames(
      execFileSync('tasklist', ['/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      })
    );
  } catch {
    return null;
  }

  const candidates = listening.filter(({ pid }) =>
    /opencode/i.test(names.get(pid) || '')
  );
  for (const { port } of candidates) {
    const base = await probePort(port);
    if (base) return base;
  }
  return null;
}

/**
 * Resolve the OpenCode service base URL (or null when not found).
 * Cached for 300s. Async because probing uses fetch.
 */
export async function discoverBase() {
  const env = (process.env.OPENCODE_API_URL || '').trim().replace(/\/+$/, '');
  if (env) return env;

  if (cachedBase !== undefined && Date.now() - cachedAt < DISCOVER_CACHE_MS) {
    return cachedBase;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    let base = null;
    try {
      base = (await discover()) || null;
    } catch {
      base = null;
    }
    cachedBase = base;
    cachedAt = Date.now();
    if (!base) {
      console.warn(
        '[agent-bus] wake: no OpenCode service discovered on 127.0.0.1 ' +
          '(set OPENCODE_API_URL to override); wake skipped'
      );
    }
    return base;
  })()
    .catch(() => null)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

// --- auth -------------------------------------------------------------------

/** Read ~/.config/opencode/service.json → "Basic ..." header value, or null. */
export function getAuth() {
  try {
    const file = path.join(os.homedir(), AUTH_FILE);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed.password !== 'string' || !parsed.password) {
      return null;
    }
    return `Basic ${Buffer.from(`opencode:${parsed.password}`, 'utf8').toString('base64')}`;
  } catch {
    return null; // missing/unreadable file → caller sends without auth
  }
}

// --- wake -------------------------------------------------------------------

/**
 * Ask OpenCode to start a turn in `openCodeSessionId` with `text`.
 * Returns { ok: boolean, status: number|string }. Never throws.
 */
export async function wake(openCodeSessionId, text) {
  if (!isEnabled()) return { ok: false, status: 'disabled' };
  if (typeof openCodeSessionId !== 'string' || !openCodeSessionId.trim()) {
    return { ok: false, status: 'no-session-id' };
  }
  try {
    const base = await discoverBase();
    if (!base) return { ok: false, status: 'no-base' };
    const auth = getAuth();
    const res = await fetch(
      `${base}/api/session/${encodeURIComponent(openCodeSessionId.trim())}/prompt`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth ? { Authorization: auth } : {}),
        },
         // `delivery` mode is configurable via OPENCODE_WAKE_MODE (queue|steer),
         // defaulting to queue so a busy agent is never interrupted.
         body: JSON.stringify({ text, delivery: wakeMode() }),
         signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      }
    );
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: (err && err.message) || String(err) };
  }
}
