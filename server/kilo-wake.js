// Kilo wake: lets the daemon notify a Kilo Code session when a bus message
// arrives by POSTing <base>/session/<id>/prompt_async (fire-and-forget).
//
// Base URL resolution:
//   1. KILO_API_URL env var, if set.
//   2. The Kilo daemon state file (~/.local/state/kilo/daemon.json) written by
//      `kilo daemon start` — carries url + username + password, so it is both
//      the discovery source AND the credential source. Probed before use.
//   3. Auto-discover: netstat -ano → PIDs LISTENING on 127.0.0.1, tasklist →
//      process names matching /kilo/i, then probe each candidate port.
//      Result cached 300s (including "not found").
//   3. Nothing found → null (wake skipped for that attempt, one warn line).
//
// Probes use GET /session (read-only session list). Never POST /session: that
// endpoint CREATES a session, so probing with it littered the user's Kilo
// database with empty sessions on every discovery.
//
// Auth: `KILO_SERVER_PASSWORD` env var (username `KILO_SERVER_USERNAME`, default
// `kilo`), else the password from the daemon state file. If neither exists, the
// request is sent without auth (plain `kilo serve` runs unsecured).
// Kill switch: KILO_WAKE=0 disables wake entirely.
// This module NEVER throws: every failure is caught and returned/logged.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DISCOVER_CACHE_MS = 300_000; // cache discovery (incl. "not found") 5 min
const PROBE_TIMEOUT_MS = 2_000; // probe candidate port
const WAKE_TIMEOUT_MS = 5_000; // prompt_async POST
const DAEMON_STATE = path.join('.local', 'state', 'kilo', 'daemon.json');

// undefined = not probed yet, null = not found, string = base URL
let cachedBase;
let cachedAt = 0;
let inflight = null;
// Cached daemon state file contents (null = absent/unreadable). Re-read at most
// once per discovery window so a restarted daemon is picked up.
let cachedDaemon;
let cachedDaemonAt = 0;
// Epoch counter: invalidated on every invalidateBase() call. An in-flight
// discovery captures the epoch at start and only writes the cache if the
// epoch is unchanged when it settles, preventing a stale result from
// overwriting a fresh invalidation.
let cacheEpoch = 0;

/** Invalidate the cached base URL (and any in-flight discovery). */
export function invalidateBase() {
  cacheEpoch++;
  cachedBase = undefined;
  cachedAt = 0;
  inflight = null;
}

/** Invalidate the cached daemon state file contents. */
export function invalidateDaemon() {
  cachedDaemon = undefined;
  cachedDaemonAt = 0;
}

/** Test-only: read current cache state. */
export function _getCacheState() {
  return {
    base: cachedBase,
    baseAt: cachedAt,
    daemon: cachedDaemon,
    daemonAt: cachedDaemonAt,
    epoch: cacheEpoch,
  };
}

/** Test-only: overwrite cache state. */
export function _setCacheState(state = {}) {
  if (Object.prototype.hasOwnProperty.call(state, 'base')) cachedBase = state.base;
  if (Object.prototype.hasOwnProperty.call(state, 'baseAt')) cachedAt = state.baseAt;
  if (Object.prototype.hasOwnProperty.call(state, 'daemon')) cachedDaemon = state.daemon;
  if (Object.prototype.hasOwnProperty.call(state, 'daemonAt')) cachedDaemonAt = state.daemonAt;
  if (Object.prototype.hasOwnProperty.call(state, 'inflight')) inflight = state.inflight;
  if (Object.prototype.hasOwnProperty.call(state, 'epoch')) cacheEpoch = state.epoch;
}

/** Wake enabled? KILO_WAKE=0 is the kill switch. */
export function isEnabled() {
  return process.env.KILO_WAKE !== '0';
}

// --- discovery helpers ------------------------------------------------------

/** Parse `netstat -ano` output → [{ port, pid }] for 127.0.0.1 LISTENING rows. */
export function parseListening(netstatOut) {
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
export function processNames(tasklistOut) {
  const names = new Map();
  for (const line of String(tasklistOut).split(/\r?\n/)) {
    const m = /^\s*"([^"]*)","(\d+)"/.exec(line);
    if (m) names.set(m[2], m[1]);
  }
  return names;
}

/**
 * Read `kilo daemon` state → { url, username, password } or null.
 * This file is written by `kilo daemon start` and holds the live port and the
 * generated Basic-auth password, so no env var is needed to reach the daemon.
 */
function readDaemonState() {
  if (cachedDaemon !== undefined && Date.now() - cachedDaemonAt < DISCOVER_CACHE_MS) {
    return cachedDaemon;
  }
  let state = null;
  try {
    const file = path.join(os.homedir(), DAEMON_STATE);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const url = typeof parsed?.url === 'string' ? parsed.url.trim() : '';
    if (url) {
      state = {
        url: url.replace(/\/+$/, ''),
        username:
          (typeof parsed.username === 'string' && parsed.username.trim()) || 'kilo',
        password:
          typeof parsed.password === 'string' && parsed.password
            ? parsed.password
            : null,
      };
    }
  } catch {
    state = null; // no daemon ever started, or file unreadable
  }
  cachedDaemon = state;
  cachedDaemonAt = Date.now();
  return state;
}

/**
 * Read-only probe: does `base` answer as a Kilo server?
 * GET /session returns the session list — it never mutates state (unlike
 * POST /session, which would create a session per probe).
 */
async function probeBase(base, auth) {
  try {
    const res = await fetch(`${base}/session`, {
      method: 'GET',
      headers: auth ? { Authorization: auth } : undefined,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const json = await res.json();
    return Array.isArray(json);
  } catch {
    return false;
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

  const auth = getAuth();
  const candidates = listening.filter(({ pid }) =>
    /kilo/i.test(names.get(pid) || '')
  );
  for (const { port } of candidates) {
    const base = `http://127.0.0.1:${port}`;
    if (await probeBase(base, auth)) return base;
  }
  return null;
}

/**
 * Resolve the Kilo Code server base URL (or null when not found).
 * Cached for 300s. Async because probing uses fetch.
 */
export async function discoverBase() {
  const env = (process.env.KILO_API_URL || '').trim().replace(/\/+$/, '');
  if (env) return env;

  if (cachedBase !== undefined && Date.now() - cachedAt < DISCOVER_CACHE_MS) {
    return cachedBase;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    const epoch = cacheEpoch;
    let base = null;
    try {
      // Preferred: the daemon state file (url + credentials in one place).
      const daemon = readDaemonState();
      if (daemon && (await probeBase(daemon.url, buildAuth(daemon)))) {
        base = daemon.url;
      } else {
        base = (await discover()) || null;
      }
    } catch {
      base = null;
    }
    // Only write the cache if no invalidation landed during this flight.
    // Otherwise a stale result would silently overwrite a fresh invalidation
    // and re-cache the old URL for another 300s.
    if (epoch === cacheEpoch) {
      cachedBase = base;
      cachedAt = Date.now();
      if (!base) {
        console.warn(
          '[agent-bus] wake: no Kilo Code server discovered on 127.0.0.1 ' +
            '(run `kilo daemon start`, or set KILO_API_URL to override); wake skipped'
        );
      }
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

/** Build a Basic header value from an explicit username/password pair. */
function buildAuth({ username, password }) {
  if (!password) return null;
  const user = (username || 'kilo').trim() || 'kilo';
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

/**
 * Kilo Basic-auth header.
 *   1. KILO_SERVER_PASSWORD env var (username KILO_SERVER_USERNAME, default kilo)
 *   2. password from the `kilo daemon` state file
 *   3. null → sent without auth (plain unsecured `kilo serve`)
 */
export function getAuth() {
  const envPassword = process.env.KILO_SERVER_PASSWORD;
  if (envPassword) {
    return buildAuth({
      username: process.env.KILO_SERVER_USERNAME || 'kilo',
      password: envPassword,
    });
  }
  const daemon = readDaemonState();
  if (daemon && daemon.password) return buildAuth(daemon);
  return null;
}

// --- wake -------------------------------------------------------------------

/**
 * Ask Kilo Code to start a turn in `kiloSessionId` with `text`.
 * Uses POST /session/{id}/prompt_async (fire-and-forget).
 * Returns { ok: boolean, status: number|string }. Never throws.
 */
export async function wake(kiloSessionId, text) {
  if (!isEnabled()) return { ok: false, status: 'disabled' };
  if (typeof kiloSessionId !== 'string' || !kiloSessionId.trim()) {
    return { ok: false, status: 'no-session-id' };
  }
  try {
    const base = await discoverBase();
    if (!base) return { ok: false, status: 'no-base' };
    const auth = getAuth();
    const res = await fetch(
      `${base}/session/${encodeURIComponent(kiloSessionId.trim())}/prompt_async`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify({ parts: [{ type: 'text', text }] }),
        signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      }
    );
    if (res.status === 401) {
      // Credentials rotated: re-read daemon state next time, keep base URL.
      invalidateDaemon();
    }
    return { ok: res.ok, status: res.status };
  } catch (err) {
    // Connection refused/reset: daemon likely moved ports. Invalidate both
    // caches so the next message re-discovers instead of waiting 300s.
    invalidateBase();
    invalidateDaemon();
    return { ok: false, status: (err && err.message) || String(err) };
  }
}
