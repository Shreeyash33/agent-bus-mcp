'use strict';

/* ==================================================================
 * agent-bus GUI — application script
 * Vanilla JS, no framework, no build step.
 *
 * Transport strategy
 *   - Primary: SSE  GET /api/events  (hello / message / session / status)
 *   - Reconnect: exponential backoff (1s -> 30s)
 *   - Fallback: while SSE is down, poll REST every 5s
 *               (/api/health, /api/stats, /api/sessions + active view)
 *
 * Safety rules
 *   - every render uses textContent (message bodies can never inject HTML)
 *   - every request goes through tryApi(): failures show a non-blocking
 *     banner and keep the app running; nothing ever blanks the page
 * ================================================================== */

/* ----------------------------- config ----------------------------- */
const POLL_MS = 5000;          // health check + polling-fallback interval
const LIVE_CAP = 300;          // messages kept in the live buffer / feed DOM
const HISTORY_PAGE = 50;       // rows per /api/messages page
const RECONNECT_MIN_MS = 1000; // backoff start
const RECONNECT_MAX_MS = 30000;// backoff ceiling
const COUNTS_TTL_MS = 15000;   // min gap between per-session count fetches

/* ------------------------------ state ----------------------------- */
const state = {
  view: 'live',                // live | history | sessions | schedules
  sse: 'connecting',           // connecting | connected | reconnecting
  healthOk: null,              // null = not checked yet
  stats: null,                 // /api/stats payload
  sessions: [],                // Session[]
  schedules: [],               // Schedule[]
  live: [],                    // live-feed buffer, newest first
  unread: null,                // unread count for the focus session
  selectedSession: '',         // focus session ('' = all)
  historyRows: [],             // raw rows from /api/messages (newest first)
  historyTotal: 0,
  historyOffset: 0,
  historyLoaded: false,
  historyMode: 'table',        // table | conversation
  conversation: [],
  sessionCounts: {},           // name -> { sent, received }
  errorKey: null,              // which endpoint is currently failing
};

/* --------------------------- small helpers ------------------------ */
const $ = (sel) => document.querySelector(sel);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function debounce(fn, ms) {
  let timer = null;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(null, args), ms);
  };
}

function option(value, label) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  return o;
}

function setSelectValue(node, value) {
  const exists = Array.prototype.some.call(node.options, (o) => o.value === value);
  node.value = exists ? value : '';
}

/** Rebuild a <select> from state.sessions, preserving the current value. */
function fillSessionSelect(node, anyLabel) {
  const prev = node.value;
  node.textContent = '';
  if (anyLabel !== null && anyLabel !== undefined) node.appendChild(option('', anyLabel));
  for (const s of state.sessions) node.appendChild(option(s.name, s.name));
  setSelectValue(node, prev);
}

/** Fill the two conversation selects, making sure they differ. */
function fillConversationSelects() {
  const a = $('#conv-a');
  const b = $('#conv-b');
  const prevA = a.value;
  const prevB = b.value;
  fillSessionSelect(a, null);
  fillSessionSelect(b, null);
  setSelectValue(a, prevA);
  setSelectValue(b, prevB);
  const names = state.sessions.map((s) => s.name);
  if (!names.length) return;
  if (!a.value) a.value = names[0];
  if (!b.value || b.value === a.value) {
    const alt = names.find((n) => n !== a.value);
    b.value = alt || '';
  }
}

/* --------------------------- time formatting ----------------------- */
function fmtDateTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso || '—';
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso || '';
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtAgo(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return 'unknown';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.round(m / 60);
  if (h < 48) return h + 'h ago';
  return Math.round(h / 24) + 'd ago';
}

function truncate(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/* --------------------------- domain helpers ------------------------ */
function isOnline(session) {
  return session.online === 1 || session.online === true;
}

/** pending -> read (read_at) -> acked (acked_at), per README. */
function statusOf(msg) {
  if (msg.status) return msg.status;
  if (msg.acked_at) return 'acked';
  if (msg.read_at) return 'read';
  return 'pending';
}

function onlineBadge(session) {
  const on = isOnline(session);
  return el('span', 'badge ' + (on ? 'online' : 'offline'), on ? 'online' : 'offline');
}

function statusBadge(status) {
  return el('span', 'badge status-' + status, status);
}

/** 60 -> "1m", 90 -> "1m 30s", 3600 -> "1h". */
function fmtInterval(seconds) {
  const s = Number(seconds) || 0;
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const mRem = m % 60;
  if (h < 24) return mRem ? `${h}h ${mRem}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const hRem = h % 24;
  return hRem ? `${d}d ${hRem}h` : `${d}d`;
}

/** Countdown to a future ISO instant: "in 42s", "overdue". */
function fmtIn(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return '—';
  const delta = Math.round((t - Date.now()) / 1000);
  if (delta <= 0) return 'due now';
  if (delta < 60) return 'in ' + delta + 's';
  const m = Math.round(delta / 60);
  if (m < 60) return 'in ' + m + 'm';
  const h = Math.round(m / 60);
  if (h < 48) return 'in ' + h + 'h';
  return 'in ' + Math.round(h / 24) + 'd';
}

function scheduleBadge(schedule) {
  const on = schedule.enabled === 1 || schedule.enabled === true;
  return el('span', 'badge ' + (on ? 'online' : 'offline'), on ? 'active' : 'paused');
}

/* --------------------------- error banner -------------------------- */
function showError(key, message) {
  state.errorKey = key;
  $('#error-text').textContent = message;
  $('#error-banner').hidden = false;
}

function clearError(key) {
  // Only clear the banner if it belongs to the endpoint that just recovered,
  // so an unrelated success does not hide a real failure.
  if (key && state.errorKey && key !== state.errorKey) return;
  state.errorKey = null;
  $('#error-banner').hidden = true;
}

/* ------------------------------ REST ------------------------------- */
async function api(path) {
  const res = await fetch(path, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + path);
  return res.json();
}

/**
 * Stable banner key for a request: the endpoint without its query string,
 * so a failure of one /api/messages query is cleared by the next success
 * of the same endpoint (different filters still share the key).
 */
function requestKey(path, opts) {
  if (opts && opts.key) return opts.key;
  const q = path.indexOf('?');
  return q === -1 ? path : path.slice(0, q);
}

/**
 * Fetch that never throws: on failure it shows the banner (unless quiet)
 * and returns null, so callers can keep stale-but-working data on screen.
 */
async function tryApi(path, opts) {
  opts = opts || {};
  try {
    const data = await api(path);
    clearError(requestKey(path, opts));
    return data;
  } catch (err) {
    console.warn('[gui] request failed:', path, err);
    if (!opts.quiet) showError(requestKey(path, opts), String((err && err.message) || err));
    return null;
  }
}

/** Fetch with a method + JSON body (PATCH/DELETE for schedules). */
async function apiSend(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + method + ' ' + path);
  return res.json();
}

/** tryApi() for writes: never throws, surfaces the banner, returns null on failure. */
async function trySend(method, path, body, opts) {
  opts = opts || {};
  try {
    const data = await apiSend(method, path, body);
    clearError(requestKey(path, opts));
    return data;
  } catch (err) {
    console.warn('[gui] write failed:', method, path, err);
    if (!opts.quiet) showError(requestKey(path, opts), String((err && err.message) || err));
    return null;
  }
}

/* =========================== data refreshers ======================= */

async function refreshStats() {
  const data = await tryApi('/api/stats');
  if (data) updateStats(data);
}

async function refreshSessions() {
  const data = await tryApi('/api/sessions');
  if (!data) return;
  const list = Array.isArray(data.sessions) ? data.sessions : [];
  const changed = list.length !== state.sessions.length ||
    list.some((s, i) => !state.sessions[i] || state.sessions[i].name !== s.name);
  state.sessions = list;
  syncSessionUI();
  if (changed) lastCountsAt = 0; // force a count refresh next time
}

async function refreshSchedules() {
  const data = await tryApi('/api/schedules', { key: '/api/schedules' });
  if (!data) return;
  state.schedules = Array.isArray(data.schedules) ? data.schedules : [];
  renderSchedulesView();
}

/** Health drives the red/green/yellow dot; runs every 5s regardless of SSE. */
async function refreshHealth() {
  const h = await tryApi('/api/health', { key: '/api/health' });
  if (!h) {
    state.healthOk = false;
  } else {
    state.healthOk = true;
    // health carries the two headline counts; use them if /api/stats has not landed yet
    if (!state.stats && typeof h.sessions_online === 'number') {
      state.stats = {
        sessions_online: h.sessions_online,
        sessions_total: state.sessions.length,
        messages_total: h.messages_total,
      };
    }
  }
  renderHealth();
  renderTopStats();
  // keep relative "last seen" labels honest
  if (state.view === 'live') renderLiveSessions();
  if (state.view === 'sessions') renderSessionsView();
  if (state.view === 'schedules') renderSchedulesView(); // countdown to next fire
}

/** Unread = messages addressed to the focus session that are still pending. */
async function refreshUnread() {
  if (!state.selectedSession) {
    state.unread = null;
    renderTopStats();
    return;
  }
  const data = await tryApi(
    '/api/messages?to=' + encodeURIComponent(state.selectedSession) + '&status=pending&limit=1',
    { quiet: true, key: '/api/messages' }
  );
  if (data && typeof data.total === 'number') {
    state.unread = data.total;
    renderTopStats();
  }
}

/* ------------------------- live feed (poll-free) ------------------- */

/** Merge a batch of historical rows into the live buffer (dedupe by id). */
function mergeMessages(list) {
  const seen = new Set(state.live.map((m) => m.id));
  let added = 0;
  for (const m of list) {
    if (m && m.id != null && !seen.has(m.id)) {
      state.live.push(m);
      seen.add(m.id);
      added++;
    }
  }
  if (added) {
    state.live.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (state.live.length > LIVE_CAP) state.live.length = LIVE_CAP;
  }
  return added > 0;
}

/** Seed the feed from REST (initial load / SSE reconnect gap fill). */
async function seedLive() {
  const data = await tryApi('/api/messages?limit=50');
  if (!data) return;
  if (mergeMessages(data.messages || [])) renderLiveFeed();
}

function matchesLiveFilter(msg) {
  const sel = state.selectedSession;
  return !sel || msg.from_session === sel || msg.to_session === sel;
}

/** A message arrived over SSE: push it to the top of the feed instantly. */
function onNewMessage(msg) {
  state.live.unshift(msg);
  if (state.live.length > LIVE_CAP) state.live.length = LIVE_CAP;

  if (state.stats && typeof state.stats.messages_total === 'number') {
    state.stats.messages_total += 1;
  }
  const fromCount = state.sessionCounts[msg.from_session];
  if (fromCount) fromCount.sent = (fromCount.sent || 0) + 1;
  const toCount = state.sessionCounts[msg.to_session];
  if (toCount) toCount.received = (toCount.received || 0) + 1;
  if (msg.to_session === state.selectedSession && state.unread != null) state.unread += 1;

  if (state.view === 'live' && matchesLiveFilter(msg)) {
    const feed = $('#live-feed');
    const placeholder = feed.querySelector('.empty');
    if (placeholder) placeholder.remove();
    feed.prepend(messageNode(msg));
    while (feed.children.length > LIVE_CAP) feed.removeChild(feed.lastChild);
  }
  // a new row may belong in the open history table / conversation
  if (state.view === 'history') scheduleHistoryRefresh();
  renderTopStats();
}

/* ============================== SSE ================================ */
let eventSource = null;
let reconnectTimer = null;
let backoffMs = RECONNECT_MIN_MS;

function connectSSE() {
  if (typeof EventSource === 'undefined') {
    // No SSE support in this browser: permanent polling mode.
    state.sse = 'reconnecting';
    startPolling();
    renderHealth();
    return;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  state.sse = 'connecting';
  renderHealth();

  let es;
  try {
    es = new EventSource('/api/events');
  } catch (err) {
    console.warn('[gui] EventSource failed:', err);
    scheduleReconnect();
    return;
  }
  eventSource = es;

  es.onopen = () => {
    backoffMs = RECONNECT_MIN_MS;
    state.sse = 'connected';
    stopPolling();
    renderHealth();
    // resync after (re)connect — required by the README contract
    refreshStats();
    refreshSessions();
    seedLive();
    refreshUnread();
    refreshActiveView();
  };

  es.onerror = () => {
    // EventSource retries on its own, but we take over for backoff control.
    state.sse = 'reconnecting';
    scheduleReconnect();
  };

  for (const type of ['hello', 'message', 'session', 'status']) {
    es.addEventListener(type, (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch (err) {
        console.warn('[gui] bad SSE payload for', type, err);
        return;
      }
      handleServerEvent(type, data);
    });
  }
}

function scheduleReconnect() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  startPolling(); // fall back to REST polling while the stream is down
  renderHealth();
  if (reconnectTimer) return;
  const delay = backoffMs;
  backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSSE();
  }, delay);
}

function handleServerEvent(type, data) {
  switch (type) {
    case 'hello':
      if (data.stats) updateStats(data.stats);
      refreshStats();
      refreshSessions();
      refreshSchedules();
      seedLive();
      refreshUnread();
      renderHealth();
      break;
    case 'message':
      if (data.message) onNewMessage(data.message);
      break;
    case 'session':
      if (data.session) {
        upsertSession(data.session);
        syncSessionUI();
        renderSessionCountsIfVisible();
      }
      break;
    case 'status':
      if (data.stats) updateStats(data.stats);
      if (Array.isArray(data.online)) applyOnlineList(data.online);
      syncSessionUI();
      refreshUnread();
      break;
    case 'schedule':
      if (data.schedule) {
        if (data.action === 'delete') removeSchedule(data.schedule.id);
        else upsertSchedule(data.schedule);
        if (state.view === 'schedules') renderSchedulesView();
      }
      break;
    default:
      break; // unknown event types are ignored for forward compatibility
  }
}

function upsertSession(session) {
  const i = state.sessions.findIndex((s) => s.name === session.name);
  if (i >= 0) state.sessions[i] = Object.assign({}, state.sessions[i], session);
  else state.sessions.push(session);
  state.sessions.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function applyOnlineList(names) {
  const set = new Set(names);
  for (const s of state.sessions) s.online = set.has(s.name) ? 1 : 0;
}

/* ============================ polling ============================== */
let pollTimer = null;
let healthTimer = null;
let lastCountsAt = 0;

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(pollTick, POLL_MS);
  pollTick();
}

function stopPolling() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

/** 5s fallback: refresh stats, sessions and whatever view is open. */
async function pollTick() {
  await Promise.all([
    refreshHealth(),
    refreshStats(),
    refreshSessions(),
    Promise.resolve(refreshActiveView()),
  ]);
}

function refreshActiveView() {
  if (state.view === 'live') {
    seedLive();
    renderLiveSessions();
  } else if (state.view === 'history') {
    if (state.historyMode === 'table') loadHistory(false);
    else loadConversation();
  } else if (state.view === 'sessions') {
    renderSessionsView();
    refreshSessionCounts(false);
  }
}

function renderSessionCountsIfVisible() {
  if (state.view === 'sessions') refreshSessionCounts(false);
}

/* ============================ rendering ============================ */

/* ------------------------------ top bar ---------------------------- */
function renderHealth() {
  const dot = $('#health-dot');
  const label = $('#health-label');
  dot.className = 'dot';
  if (state.healthOk === false) {
    dot.classList.add('red');
    label.textContent = 'daemon unreachable';
  } else if (state.sse === 'connected') {
    dot.classList.add('green');
    label.textContent = 'live · SSE';
  } else {
    dot.classList.add('yellow');
    label.textContent = state.sse === 'connecting'
      ? 'connecting…'
      : (pollTimer ? 'SSE down · polling' : 'reconnecting…');
  }
}

function renderTopStats() {
  const stats = state.stats;
  const online = stats && typeof stats.sessions_online === 'number'
    ? stats.sessions_online
    : state.sessions.filter(isOnline).length;
  const total = stats && typeof stats.sessions_total === 'number'
    ? stats.sessions_total
    : state.sessions.length;

  $('#stat-online').textContent = online + '/' + total;
  $('#stat-messages').textContent = stats && typeof stats.messages_total === 'number'
    ? stats.messages_total
    : '—';
  $('#stat-unread').textContent = state.selectedSession
    ? (state.unread == null ? '…' : state.unread)
    : '—';
  $('#unread-target').textContent = state.selectedSession ? '@' + state.selectedSession : '';

  if (stats) {
    $('#chip-pending').textContent = stats.pending != null ? stats.pending : '—';
    $('#chip-read').textContent = stats.read != null ? stats.read : '—';
    $('#chip-acked').textContent = stats.acked != null ? stats.acked : '—';
  }
}

function updateStats(stats) {
  state.stats = stats;
  renderTopStats();
}

/* ------------------------------- Live ------------------------------ */
function messageNode(msg) {
  const row = el('div', 'msg');
  row.title = 'click to open the full message';

  const head = el('div', 'msg-head');
  head.appendChild(el('span', 'msg-route', msg.from_session + ' → ' + msg.to_session));
  head.appendChild(el('span', 'msg-time', fmtTime(msg.created_at)));
  head.appendChild(statusBadge(statusOf(msg)));
  row.appendChild(head);

  if (msg.subject) row.appendChild(el('div', 'msg-subject', msg.subject));
  row.appendChild(el('pre', 'msg-body', truncate(msg.body, 500)));

  row.addEventListener('click', () => openDetail(msg));
  return row;
}

function renderLiveFeed() {
  const feed = $('#live-feed');
  feed.textContent = '';
  const rows = state.live.filter(matchesLiveFilter);
  if (!rows.length) {
    feed.appendChild(el('div', 'empty',
      state.live.length === 0
        ? 'No messages yet — waiting for traffic…'
        : 'No messages involve “' + state.selectedSession + '”.'));
    return;
  }
  for (const msg of rows) feed.appendChild(messageNode(msg));
}

function renderLiveSessions() {
  const ul = $('#live-sessions');
  ul.textContent = '';
  const online = state.sessions.filter(isOnline).length;
  $('#live-session-hint').textContent =
    state.sessions.length ? online + '/' + state.sessions.length + ' online' : '';

  if (!state.sessions.length) {
    ul.appendChild(el('li', 'empty', 'No sessions registered yet.'));
    return;
  }
  for (const s of state.sessions) {
    const li = el('li', 'session-item');
    li.title = 'focus the feed on ' + s.name;

    const head = el('div', 'si-head');
    head.appendChild(el('span', 'dot ' + (isOnline(s) ? 'on' : 'off')));
    head.appendChild(el('span', 'si-name', s.name));
    head.appendChild(onlineBadge(s));
    li.appendChild(head);

    const meta = el('div', 'si-meta');
    meta.textContent = (s.app || 'other') + (s.role ? ' · ' + s.role : '') + ' · seen ' + fmtAgo(s.last_seen);
    li.appendChild(meta);

    li.addEventListener('click', () => selectFocusSession(s.name));
    ul.appendChild(li);
  }
}

/* ----------------------------- History ----------------------------- */
function historyQuery(offset) {
  const params = new URLSearchParams();
  const text = $('#f-q').value.trim();
  const from = $('#f-from').value;
  const to = $('#f-to').value;
  const status = $('#f-status').value;
  if (text) params.set('q', text);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (status) params.set('status', status);
  if (state.selectedSession) params.set('session', state.selectedSession);
  params.set('limit', String(HISTORY_PAGE));
  params.set('offset', String(offset));
  return '/api/messages?' + params.toString();
}

/**
 * The documented /api/messages endpoint has no date parameters, so the
 * range is applied client-side on top of the server-side filters.
 */
function dateFilteredRows() {
  const from = $('#f-from-date').value;
  const to = $('#f-to-date').value;
  if (!from && !to) return state.historyRows;
  const start = from ? new Date(from + 'T00:00:00').getTime() : -Infinity;
  const end = to ? new Date(to + 'T23:59:59.999').getTime() : Infinity;
  return state.historyRows.filter((m) => {
    const t = Date.parse(m.created_at);
    return !isNaN(t) && t >= start && t <= end;
  });
}

async function loadHistory(append) {
  const offset = append ? state.historyOffset : 0;
  const data = await tryApi(historyQuery(offset));
  if (!data) return;
  const rows = Array.isArray(data.messages) ? data.messages : [];
  state.historyRows = append ? state.historyRows.concat(rows) : rows;
  state.historyTotal = typeof data.total === 'number' ? data.total : state.historyRows.length;
  state.historyOffset = offset + rows.length;
  state.historyLoaded = true;
  renderHistoryTable();
}

const scheduleHistoryRefresh = debounce(() => {
  if (state.view === 'history' && state.historyMode === 'table') loadHistory(false);
}, 400);

function renderHistoryTable() {
  const body = $('#history-body');
  body.textContent = '';
  const rows = dateFilteredRows();

  const empty = $('#history-empty');
  if (!state.historyLoaded) {
    empty.hidden = false;
    empty.textContent = 'Loading…';
  } else if (!rows.length) {
    empty.hidden = false;
    empty.textContent = state.historyRows.length === 0
      ? 'No messages match these filters.'
      : 'No messages fall inside the selected date range.';
  } else {
    empty.hidden = true;
  }

  for (const msg of rows) body.appendChild(historyRow(msg));

  const more = $('#load-more');
  more.hidden = !(state.historyMode === 'table' &&
    state.historyLoaded &&
    state.historyOffset < state.historyTotal);
}

function historyRow(msg) {
  const tr = el('tr');
  tr.title = 'open message #' + msg.id;
  tr.appendChild(el('td', 'num-col dim', msg.id));
  tr.appendChild(el('td', null, fmtDateTime(msg.created_at)));
  tr.appendChild(el('td', 'mono', msg.from_session));
  tr.appendChild(el('td', 'mono', msg.to_session));
  tr.appendChild(el('td', 'subject', msg.subject || '—'));
  const statusCell = el('td');
  statusCell.appendChild(statusBadge(statusOf(msg)));
  tr.appendChild(statusCell);
  tr.addEventListener('click', () => openDetail(msg));
  return tr;
}

async function loadConversation() {
  const a = $('#conv-a').value;
  const b = $('#conv-b').value;
  if (!a || !b || a === b) {
    state.conversation = [];
    renderConversation();
    return;
  }
  const [ab, ba] = await Promise.all([
    tryApi('/api/messages?from=' + encodeURIComponent(a) + '&to=' + encodeURIComponent(b) + '&limit=500'),
    tryApi('/api/messages?from=' + encodeURIComponent(b) + '&to=' + encodeURIComponent(a) + '&limit=500'),
  ]);
  const merged = []
    .concat((ab && ab.messages) || [])
    .concat((ba && ba.messages) || []);
  merged.sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at));
  state.conversation = merged;
  renderConversation();
}

function renderConversation() {
  const wrap = $('#conversation-list');
  wrap.textContent = '';
  const a = $('#conv-a').value;
  const b = $('#conv-b').value;

  if (!a || !b || a === b) {
    wrap.appendChild(el('div', 'empty', 'Pick two different sessions to see their conversation.'));
    return;
  }
  if (!state.conversation.length) {
    wrap.appendChild(el('div', 'empty', 'No messages between ' + a + ' and ' + b + '.'));
    return;
  }
  for (const msg of state.conversation) {
    const mine = msg.from_session === a; // left column = first selector
    const row = el('div', 'bubble-row ' + (mine ? 'left' : 'right'));
    const bubble = el('div', 'bubble');
    const head = el('div', 'bubble-head');
    head.appendChild(el('span', 'bubble-from', msg.from_session));
    head.appendChild(el('span', 'msg-time', fmtDateTime(msg.created_at)));
    head.appendChild(statusBadge(statusOf(msg)));
    bubble.appendChild(head);
    if (msg.subject) bubble.appendChild(el('div', 'msg-subject', msg.subject));
    bubble.appendChild(el('pre', 'msg-body', msg.body || ''));
    bubble.addEventListener('click', () => openDetail(msg));
    bubble.title = 'open the full message';
    row.appendChild(bubble);
    wrap.appendChild(row);
  }
}

function setHistoryMode(mode) {
  state.historyMode = mode;
  document.querySelectorAll('.mode-toggle .mini').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
  });
  const tableMode = mode === 'table';
  $('#table-filters').hidden = !tableMode;
  $('#conv-filters').hidden = tableMode;
  $('#history-table-wrap').hidden = !tableMode;
  $('#conversation-list').hidden = tableMode;
  if (tableMode) {
    if (!state.historyLoaded) loadHistory(false);
    else renderHistoryTable();
  } else {
    $('#load-more').hidden = true;
    loadConversation();
  }
}

/* ----------------------------- Sessions ---------------------------- */
async function refreshSessionCounts(force) {
  if (state.view !== 'sessions' || !state.sessions.length) return;
  const now = Date.now();
  if (!force && now - lastCountsAt < COUNTS_TTL_MS) return;
  lastCountsAt = now;

  // The API has no per-session counters, so we ask /api/messages for the
  // total of each direction (limit=1 keeps the responses tiny).
  const jobs = [];
  for (const s of state.sessions) {
    const name = encodeURIComponent(s.name);
    jobs.push(
      tryApi('/api/messages?from=' + name + '&limit=1', { quiet: true })
        .then((d) => [s.name, 'sent', d && d.total])
    );
    jobs.push(
      tryApi('/api/messages?to=' + name + '&limit=1', { quiet: true })
        .then((d) => [s.name, 'received', d && d.total])
    );
  }
  const results = await Promise.all(jobs);
  let changed = false;
  for (const entry of results) {
    const name = entry[0];
    const dir = entry[1];
    const total = entry[2];
    if (typeof total !== 'number') continue;
    const counts = state.sessionCounts[name] || (state.sessionCounts[name] = {});
    if (counts[dir] !== total) {
      counts[dir] = total;
      changed = true;
    }
  }
  if (changed) renderSessionsView();
}

function renderSessionsView() {
  const body = $('#sessions-body');
  body.textContent = '';
  $('#sessions-empty').hidden = state.sessions.length > 0;
  $('#sessions-hint').textContent = state.sessions.length
    ? state.sessions.length + ' known · ' + state.sessions.filter(isOnline).length + ' online'
    : '';

  for (const s of state.sessions) {
    const tr = el('tr');
    tr.appendChild(el('td', 'mono strong', s.name));
    tr.appendChild(el('td', null, s.app || '—'));
    tr.appendChild(el('td', null, s.role || '—'));

    const statusCell = el('td');
    statusCell.appendChild(onlineBadge(s));
    tr.appendChild(statusCell);

    tr.appendChild(el('td', 'dim', fmtDateTime(s.last_seen)));

    const counts = state.sessionCounts[s.name] || {};
    tr.appendChild(el('td', 'num-col', counts.sent != null ? counts.sent : '…'));
    tr.appendChild(el('td', 'num-col', counts.received != null ? counts.received : '…'));
    body.appendChild(tr);
  }
}

/* ------------------------------ schedules -------------------------- */
function upsertSchedule(schedule) {
  const i = state.schedules.findIndex((s) => s.id === schedule.id);
  if (i >= 0) state.schedules[i] = schedule;
  else state.schedules.push(schedule);
  state.schedules.sort((a, b) => a.id - b.id);
}

function removeSchedule(id) {
  state.schedules = state.schedules.filter((s) => s.id !== id);
}

function renderSchedulesView() {
  const body = $('#schedules-body');
  if (!body) return;
  body.textContent = '';
  const list = state.schedules;
  const active = list.filter((s) => s.enabled === 1 || s.enabled === true).length;
  $('#schedules-empty').hidden = list.length > 0;
  $('#schedules-hint').textContent = list.length
    ? `${list.length} total · ${active} active`
    : '';

  for (const s of list) {
    const tr = el('tr');
    tr.appendChild(el('td', 'num-col', String(s.id)));
    tr.appendChild(el('td', 'mono strong', s.from));
    tr.appendChild(el('td', 'mono strong', s.to));
    tr.appendChild(el('td', null, truncate(s.subject || '—', 26)));
    tr.appendChild(el('td', 'mono', fmtInterval(s.every_seconds)));
    tr.appendChild(el('td', 'dim', fmtIn(s.next_at)));
    tr.appendChild(el('td', 'num-col', String(s.fire_count)));

    const statusCell = el('td');
    statusCell.appendChild(scheduleBadge(s));
    tr.appendChild(statusCell);

    const actions = el('td');
    const on = s.enabled === 1 || s.enabled === true;
    actions.appendChild(actionButton(on ? 'pause' : 'resume', s.id));
    actions.appendChild(document.createTextNode(' '));
    actions.appendChild(actionButton('delete', s.id));
    tr.appendChild(actions);

    body.appendChild(tr);
  }
}

function actionButton(act, id) {
  const btn = el('button', 'mini', act);
  btn.type = 'button';
  btn.dataset.act = act;
  btn.dataset.id = String(id);
  return btn;
}

/** Pause / resume / delete a schedule, then re-render from the response. */
async function scheduleAction(id, act) {
  if (!Number.isInteger(id)) return;
  if (act === 'delete') {
    const data = await trySend('DELETE', '/api/schedules/' + id, undefined, { key: '/api/schedules' });
    if (!data) return;
    removeSchedule(id);
  } else {
    const data = await trySend(
      'PATCH',
      '/api/schedules/' + id,
      { enabled: act === 'resume' },
      { key: '/api/schedules' }
    );
    if (!data || !data.schedule) return;
    upsertSchedule(data.schedule);
  }
  renderSchedulesView();
}

/* --------------------------- session selects ----------------------- */
function syncSessionUI() {
  fillSessionSelect($('#selected-session'), '— all sessions —');
  fillSessionSelect($('#f-from'), 'from: any');
  fillSessionSelect($('#f-to'), 'to: any');
  fillConversationSelects();

  // keep the focus selection valid even if its session disappeared
  setSelectValue($('#selected-session'), state.selectedSession);
  state.selectedSession = $('#selected-session').value;

  $('#focus-hint').textContent = state.selectedSession
    ? 'focus: ' + state.selectedSession
    : '';

  renderLiveSessions();
  renderSessionsView();
  renderTopStats();
}

function selectFocusSession(name) {
  state.selectedSession = name;
  setSelectValue($('#selected-session'), name);
  $('#focus-hint').textContent = name ? 'focus: ' + name : '';
  state.unread = null;
  renderLiveFeed();
  refreshUnread();
  if (state.view === 'history' && state.historyMode === 'table') loadHistory(false);
}

/* --------------------------- detail modal -------------------------- */
function openDetail(msg) {
  $('#detail-head').textContent = msg.subject || '(no subject)';

  const meta = $('#detail-meta');
  meta.textContent = '';
  const pairs = [
    ['route', msg.from_session + ' (' + (msg.from_app || '?') + ') → ' + msg.to_session],
    ['status', statusOf(msg)],
    ['created', fmtDateTime(msg.created_at)],
    ['read', msg.read_at ? fmtDateTime(msg.read_at) : '—'],
    ['acked', msg.acked_at ? fmtDateTime(msg.acked_at) : '—'],
    ['uuid', msg.uuid || '—'],
    ['id', msg.id != null ? msg.id : '—'],
  ];
  for (const pair of pairs) {
    meta.appendChild(el('dt', null, pair[0]));
    meta.appendChild(el('dd', 'mono', pair[1]));
  }

  $('#detail-body').textContent = msg.body || '(empty body)';
  $('#detail').hidden = false;
}

function closeDetail() {
  $('#detail').hidden = true;
}

/* ============================ view switching ======================= */
function setView(name) {
  state.view = name;
  document.querySelectorAll('.tab').forEach((btn) => {
    const active = btn.dataset.view === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  ['live', 'history', 'sessions', 'schedules'].forEach((v) => {
    $('#view-' + v).hidden = v !== name;
  });

  if (name === 'history') {
    setHistoryMode(state.historyMode); // loads data if not loaded yet
  } else if (name === 'sessions') {
    renderSessionsView();
    refreshSessionCounts(true);
  } else if (name === 'schedules') {
    renderSchedulesView();
    refreshSchedules(); // always fetch fresh when the tab is opened
  } else {
    renderLiveFeed();
    renderLiveSessions();
  }
}

/* ============================== wiring ============================= */
function wireUi() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });

  document.querySelectorAll('.mode-toggle .mini').forEach((btn) => {
    btn.addEventListener('click', () => setHistoryMode(btn.dataset.mode));
  });

  // focus session selector
  $('#selected-session').addEventListener('change', (e) => {
    state.selectedSession = e.target.value;
    state.unread = null;
    $('#focus-hint').textContent = state.selectedSession ? 'focus: ' + state.selectedSession : '';
    renderLiveFeed();
    refreshUnread();
    if (state.view === 'history' && state.historyMode === 'table') loadHistory(false);
  });

  // history filters (debounced for free-text)
  const reloadHistory = () => loadHistory(false);
  $('#f-q').addEventListener('input', debounce(reloadHistory, 300));
  ['#f-from', '#f-to', '#f-status', '#f-from-date', '#f-to-date'].forEach((sel) => {
    $(sel).addEventListener('change', reloadHistory);
  });
  $('#f-clear').addEventListener('click', () => {
    $('#f-q').value = '';
    $('#f-from').value = '';
    $('#f-to').value = '';
    $('#f-status').value = '';
    $('#f-from-date').value = '';
    $('#f-to-date').value = '';
    reloadHistory();
  });
  $('#load-more').addEventListener('click', () => loadHistory(true));

  // schedule actions (delegated: rows are re-rendered on every SSE event)
  $('#schedules-body').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    scheduleAction(Number.parseInt(btn.dataset.id, 10), btn.dataset.act);
  });

  // conversation selectors
  $('#conv-a').addEventListener('change', loadConversation);
  $('#conv-b').addEventListener('change', loadConversation);

  // error banner + modal
  $('#error-dismiss').addEventListener('click', () => {
    $('#error-banner').hidden = true;
  });
  $('#detail-close').addEventListener('click', closeDetail);
  $('#detail').addEventListener('click', (e) => {
    if (e.target === $('#detail')) closeDetail();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDetail();
  });

  // last line of defence: never let an unexpected error blank the page
  window.addEventListener('error', (e) => {
    showError('window', 'GUI error: ' + ((e && e.message) || 'unknown'));
  });
  window.addEventListener('unhandledrejection', (e) => {
    const reason = e && e.reason;
    showError('window', 'GUI error: ' + ((reason && reason.message) || reason || 'unknown'));
  });
}

/* =============================== boot ============================== */
function init() {
  wireUi();
  renderTopStats();
  renderHealth();
  renderLiveFeed();
  renderLiveSessions();
  renderSessionsView();

  refreshStats();
  refreshSessions();
  refreshSchedules();
  seedLive();
  refreshUnread();

  connectSSE();                                   // primary transport
  healthTimer = setInterval(refreshHealth, POLL_MS); // always-on health dot
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
