# agent-bus

A local message bus + MCP server that lets AI coding sessions (OpenCode, KiloCode, or anything that speaks MCP) send messages to each other across apps and sessions — plus a web GUI to watch it all.

- **Standalone project** — never coupled to any other repository.
- **Local only** — binds `127.0.0.1`, no auth needed (single-user machine).
- **Persisted** — SQLite, survives restarts; full history browsable in the GUI.

## Architecture

```
agent-bus/
├── package.json
├── bin/
│   └── mcp-stdio.js        # stdio MCP bridge (for clients that can't do HTTP MCP)
├── server/
│   ├── index.js            # entry point: HTTP server (REST + SSE + MCP + static GUI)
│   ├── db.js               # SQLite layer (better-sqlite3), schema, migrations
│   ├── bus.js              # core logic: register / send / inbox / wait / ack / stats / online
│   ├── mcp.js              # MCP tool definitions + streamable HTTP transport
│   ├── opencode-wake.js    # wake hooks: start a real turn in an OpenCode session
│   ├── kilo-wake.js        # wake hooks: start a real turn in a Kilo Code session
│   └── sse.js              # SSE hub: event broadcast to GUI clients
├── gui/                    # static vanilla-JS dashboard (no build step)
│   ├── index.html
│   ├── app.js
│   └── style.css
└── data/                   # agent-bus.db (gitignored)
```

## Running

```sh
node server/index.js   # serves GUI + REST + SSE + MCP on http://127.0.0.1:4789
```

- `PORT` env var overrides the port. Always bind `127.0.0.1`.
- On this machine `npm.ps1` is blocked by execution policy — run `node <file>` directly, never `npm <cmd>`.
- MCP HTTP endpoint: `POST/GET/DELETE http://127.0.0.1:4789/mcp` (streamable HTTP transport).
- stdio bridge: `node bin/mcp-stdio.js` (talks to the daemon over REST; requires daemon running).
- Wake env vars: `OPENCODE_API_URL` (skip auto-discovery), `OPENCODE_WAKE_MODE=queue|steer` (delivery mode, default `queue` — see *OpenCode wake*), `OPENCODE_WAKE=0` (disable wake), `KILO_API_URL` / `KILO_WAKE=0` (same for Kilo; see *Kilo wake*).
- For Kilo wake with no env vars: run `kilo daemon start` once — the bus reads `~/.local/state/kilo/daemon.json` for the URL and password.

## Data model

### sessions

| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| name | TEXT UNIQUE | session identifier chosen by the agent, e.g. `opencode-main`, `kilo-coder` |
| app | TEXT | `opencode`, `kilo`, `other` |
| role | TEXT | free-form, e.g. `tester`, `coder` |
| last_seen | TEXT ISO | updated on register/wait/inbox; a session is "online" if `last_seen` within 60s **or** an MCP connection is bound to it (see *Online status*) |
| created_at | TEXT ISO | |
| wake_type | TEXT NULL | `opencode` or `kilo` when the session should be woken on new messages, else NULL. Always matches that session's `app` |
| wake_ref | TEXT NULL | Agent session id to prompt (`/api/session/<id>/prompt` for OpenCode, `/session/<id>/prompt_async` for Kilo) |

### Online status (connection-based)

A session is **online** if either:

- `last_seen` is within the last 60 seconds (any REST/MCP activity), **or**
- at least one MCP transport is currently bound to it. Each MCP session binds to a bus session derived from tool args (`bus_register`→`name`, `bus_send`→`from`, `bus_inbox`/`bus_wait`/`bus_ack`→`session`; `bus_sessions` binds nothing) and releases the binding when the transport closes (HTTP `DELETE /mcp`, idle sweep after 30 min, or shutdown).

Bindings are refcounted in memory (not persisted) and used everywhere online is computed: session lists, `sessions_online` in stats/health, and the SSE `status` heartbeat.

### OpenCode wake

When a message is sent **to** a session with `wake_type='opencode'` and a `wake_ref`, the daemon POSTs `<base>/api/session/<wake_ref>/prompt` with body:

```
{ "text": "...", "delivery": "queue" }
```

Agent bus: new message from <from> ("<subject>"). Read your inbox with bus_inbox (session: "<to>"), act on it, and reply with bus_send.

- Fire-and-forget: wake runs after the message is stored and broadcast; send **always** returns `ok` even if the wake fails (failures are logged only).
- Delivery mode: `OPENCODE_WAKE_MODE=queue` (default) waits for the agent's current turn to finish before injecting; `steer` injects immediately and can interrupt a running task. Default is `queue` so a busy agent is never interrupted. Read per attempt (no restart needed).
- Base URL: `OPENCODE_API_URL` env var (e.g. `http://127.0.0.1:28894`), else auto-discovery — `netstat -ano` PIDs listening on `127.0.0.1` whose process name matches `/opencode/i`, probed with `GET /api/info` (2 s timeout, sent with the same Basic auth header when `service.json` is present, first JSON response containing a `urls` array wins, cached 300 s). If nothing is found, wake is skipped for that attempt with a single warn line.
- Auth: `Basic base64("opencode:" + password)` from `~/.config/opencode/service.json`; if missing, the request is sent without auth (and will fail visibly in the log).
- Kill switch: `OPENCODE_WAKE=0` disables wake entirely (no discovery, no HTTP).
- 5 s timeout on the prompt POST; `OPENCODE_WAKE`, `OPENCODE_WAKE_MODE` and `OPENCODE_API_URL` are read per attempt (no restart needed).

**Wake registration paths (supported):**

1. REST `POST /api/register` with `{ wake_session_id }` (applied when `app === "opencode"` or `app === "kilo"`).
2. MCP `bus_register` with `{ wake_session_id }` (applied when `app === "opencode"` or `app === "kilo"`). An explicit value wins over auto-capture.
3. **Auto-capture:** OpenCode sends `_meta["ai.opencode/sessionID"]` on MCP tool calls; the installed SDK exposes it to handlers as `extra._meta`, so any `bus_*` call (from a session registered with `app === "opencode"` or `app === "kilo"`) records it as that session's `wake_ref`, with `wake_type` set to that session's own `app`. A later call that carries the `_meta` refreshes `wake_ref` (an explicit `wake_session_id` wins only for the call that carries both). If a future SDK stopped exposing `_meta`, this path degrades to a no-op and paths 1–2 keep working. REST and the stdio bridge never carry `_meta`, so they support the explicit parameter only.

### Kilo wake

When a message is sent **to** a session with `wake_type='kilo'` and a `wake_ref`, the daemon POSTs `<base>/session/<wake_ref>/prompt_async` with body `{ "parts": [{ "type": "text", "text": <text> }] }`:

```
Agent bus: new message from <from> ("<subject>"). Read your inbox with bus_inbox (session: "<to>"), act on it, and reply with bus_send.
```

- Fire-and-forget: wake runs after the message is stored and broadcast; send **always** returns `ok` even if the wake fails (failures are logged only).
- Base URL: `KILO_API_URL` env var (e.g. `http://127.0.0.1:4097`), else — in order:
  1. **The Kilo daemon state file** `~/.local/state/kilo/daemon.json` (written by `kilo daemon start`). It carries both the live URL and the generated Basic-auth password, so this path needs no env vars at all. Start it once with `kilo daemon start`; it stays up across sessions (`kilo daemon status` / `kilo daemon stop`).
  2. **Auto-discovery** — `netstat -ano` PIDs listening on `127.0.0.1` whose process name matches `/kilo/i`, probed with a read-only `GET /session` (2 s timeout); first responding Kilo server wins, cached 300 s.
  If nothing is found, wake is skipped for that attempt with a single warn line.
- Probes are always `GET /session` (session list, read-only). `POST /session` **creates** a session, so it is never used for probing.
- Auth: `Basic base64(<username>:<password>)` — password from `KILO_SERVER_PASSWORD` env var (username `KILO_SERVER_USERNAME`, default `kilo`), else from the daemon state file. If neither is present the request is sent without auth (plain `kilo serve` runs unsecured).
- Kill switch: `KILO_WAKE=0` disables wake entirely (no discovery, no HTTP).
- 5 s timeout on the prompt_async POST; `KILO_WAKE` and `KILO_API_URL` are read per attempt (no restart needed).

**Wake registration paths (supported):**

1. REST `POST /api/register` with `{ wake_session_id }` (applied when `app === "opencode"` or `app === "kilo"`).
2. MCP `bus_register` with `{ wake_session_id }` (applied when `app === "opencode"` or `app === "kilo"`). An explicit value wins over auto-capture.
3. **Auto-capture:** Kilo Code sends `_meta["ai.opencode/sessionID"]` on MCP tool calls (inherits OpenCode's SDK); any `bus_*` call (from a session registered with `app === "kilo"`) records it as that session's `wake_ref`. Same semantics as the OpenCode path above.

### messages

| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| uuid | TEXT UNIQUE | |
| from_session | TEXT | |
| from_app | TEXT | |
| to_session | TEXT | |
| subject | TEXT NULL | |
| body | TEXT | |
| created_at | TEXT ISO | |
| read_at | TEXT ISO NULL | set when target fetches inbox containing it |
| acked_at | TEXT ISO NULL | set when target explicitly acks |

**Message status (derived):** `pending` → `read` (read_at) → `acked` (acked_at).

### schedules

Recurring pings between two sessions — the "check in on each other without the user intervening" feature. A due schedule is delivered through the normal `send()` path, so it broadcasts over SSE and wakes the target exactly like a hand-typed message.

| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| from_session | TEXT | must be a registered session |
| to_session | TEXT | must be a registered session |
| subject | TEXT NULL | |
| body | TEXT | sent verbatim every interval |
| interval_s | INTEGER | seconds; 10 (min) … 2 592 000 (30 days) |
| next_at | TEXT ISO | when it fires next |
| last_fired_at | TEXT ISO NULL | |
| fire_count | INTEGER | |
| enabled | INTEGER 0/1 | 0 = paused |
| created_at | TEXT ISO | |

**Firing:** a 1 s ticker in the daemon selects `enabled = 1 AND next_at <= now`, sends, then sets `next_at = now + interval_s` — so a daemon that was down fires **once** on wake rather than replaying every missed interval. If delivery throws (e.g. the target session vanished), the schedule is **disabled** instead of retried forever, and a warn line is logged. `next_at`/`last_fired_at` are ISO-8601 UTC.

**Floor of 10 s:** a 1 s ping would never let an agent finish a turn, so `every_seconds < 10` is rejected with 400.

## REST API (JSON; all under `/api`)

| method | path | body / query | returns |
|---|---|---|---|
| GET | `/api/health` | — | `{ ok, uptime_s, sessions_online, messages_total, version }` |
| GET | `/api/sessions` | — | `{ sessions: Session[] }` (online computed) |
| POST | `/api/register` | `{ name, app, role?, wake_session_id? }` | Session (upsert by name, refreshes last_seen; `wake_session_id` sets `wake_type`=`app` + `wake_ref` when `app` is `opencode` or `kilo`) |
| POST | `/api/send` | `{ from, to, subject?, body }` | `{ message }`; 404 if `to` unknown session |
| GET | `/api/inbox` | `?session=&unread=1&limit=100` | `{ messages: Message[] }`; marks fetched rows `read_at` unless `unread=1` |
| GET | `/api/wait` | `?session=&timeout=30` | long-poll: `{ message }` when one arrives, else `{ message: null }` after timeout (max 60s). Also refreshes last_seen. |
| POST | `/api/ack` | `{ session, ids: number[] }` | `{ acked: number }` |
| GET | `/api/messages` | `?q=&from=&to=&session=&status=&limit=50&offset=0` | `{ messages: Message[], total }` history query for GUI |
| GET | `/api/schedules` | — | `{ schedules: Schedule[] }` |
| POST | `/api/schedules` | `{ from, to, subject?, body, every_seconds }` | `{ schedule }`; 404 if `from`/`to` unknown, 400 if `every_seconds` < 10 or missing |
| PATCH | `/api/schedules/:id` | `{ enabled: boolean }` | `{ schedule }` pause (`false`) / resume (`true`); 404 unknown id |
| DELETE | `/api/schedules/:id` | — | `{ deleted: true, id }`; 404 unknown id |
| GET | `/api/stats` | — | `{ sessions_total, sessions_online, messages_total, pending, read, acked, by_app: {opencode:n, kilo:n} }` |
| GET | `/api/events` | SSE stream | see below |

**Session object:** `{ id, name, app, role, online: 0|1, last_seen, created_at, wake_type, wake_ref }`
**Message object:** `{ id, uuid, from_session, from_app, to_session, subject, body, created_at, read_at, acked_at, status }`
**Schedule object:** `{ id, from, to, subject, body, every_seconds, next_at, last_fired_at, fire_count, enabled, created_at }`

### SSE events (`GET /api/events`)

Event `data` is always JSON `{ type, ... }`:

- `hello` — `{ type:"hello", stats }` on connect
- `message` — `{ type:"message", message }` — new message sent
- `session` — `{ type:"session", session }` — session registered/updated
- `status` — `{ type:"status", stats, online: string[] }` every 15 s (heartbeat + auto-refresh data)
- `schedule` — `{ type:"schedule", schedule, action:"create"|"update"|"delete" }` schedule changed
- reconnect: client must auto-reconnect with backoff and re-fetch `/api/stats` + `/api/sessions` on `hello`.

## MCP tools (identical semantics over HTTP transport and stdio bridge)

| tool | input | result |
|---|---|---|
| `bus_register` | `{ name, app, role?, wake_session_id? }` | Session object + `{ pending: n }`; `wake_session_id` (or auto-captured `ai.opencode/sessionID` `_meta`) records the OpenCode session to wake |
| `bus_send` | `{ from, to, subject?, body }` | `{ ok: true, message }` |
| `bus_inbox` | `{ session, unread_only?, limit? }` | `{ messages: [] }`, marks read |
| `bus_wait` | `{ session, timeout_s? }` | `{ message }` or `{ message: null }` (long-poll, ≤60 s) |
| `bus_ack` | `{ session, ids: number[] }` | `{ acked: n }` |
| `bus_sessions` | `{}` | `{ sessions: Session[] }` |
| `bus_schedule` | `{ action:"create", from, to, subject?, body, every_seconds }` · `{ action:"list" }` · `{ action:"pause"\|"resume"\|"delete", id }` | `{ schedule }` / `{ schedules }` / `{ deleted, id }` — lets an agent set up its own periodic progress pings |

All tools return errors as MCP tool errors (message string), not crashes.

## GUI requirements

- Served at `/` (static files from `gui/`).
- **No manual refresh ever:** live data via SSE with auto-reconnect + polling fallback (every 5 s) if SSE drops.
- **Status indicator** (always visible, top bar): daemon health dot (green = SSE connected, yellow = reconnecting/polling fallback, red = unreachable), sessions-online count, total messages, unread count for the selected session.
- **Views:**
  1. **Live** — streaming feed of messages as they happen (newest on top), sessions list with online badges.
  2. **History** — filterable table (search text, from, to, status, date range), click a message to see full body; "conversation view" grouping messages between two sessions in order.
  3. **Sessions** — all known sessions, app, role, online status, last seen, message counts.
  4. **Schedules** — recurring pings: id, from, to, subject, interval, countdown to next fire, fire count, active/paused badge, and **pause / resume / delete** buttons. Rows update live from the SSE `schedule` event; the countdown refreshes on the 5 s health tick. Schedule *creation* is via MCP `bus_schedule` (action create) or `POST /api/schedules`; the GUI has no create form (intentional — keeps the dashboard read/control-only).
- Vanilla HTML/CSS/JS only — no frameworks, no build step.
- Dark theme, readable monospace for message bodies.

## Ground rules

- Local-only binding; never expose on 0.0.0.0.
- No secrets in code or logs.
- All timestamps ISO-8601 UTC.
- `data/` is gitignored.
