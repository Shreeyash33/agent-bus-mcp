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
│   ├── bus.js              # core logic: register / send / inbox / wait / ack / stats
│   ├── mcp.js              # MCP tool definitions + streamable HTTP transport
│   └── sse.js              # SSE hub: event broadcast to GUI clients
├── gui/                    # static vanilla-JS dashboard (no build step)
│   ├── index.html
│   ├── app.js
│   └── style.css
└── data/                   # agent-bus.db (gitignored)
```

## Running

```sh
npm install
npm start          # serves GUI + REST + SSE + MCP on http://127.0.0.1:4789
```

- `PORT` env var overrides the port. Always bind `127.0.0.1`.
- MCP HTTP endpoint: `POST/GET/DELETE http://127.0.0.1:4789/mcp` (streamable HTTP transport).
- stdio bridge: `node bin/mcp-stdio.js` (talks to the daemon over REST; requires daemon running).

## Data model

### sessions

| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| name | TEXT UNIQUE | session identifier chosen by the agent, e.g. `opencode-main`, `kilo-coder` |
| app | TEXT | `opencode`, `kilo`, `other` |
| role | TEXT | free-form, e.g. `tester`, `coder` |
| last_seen | TEXT ISO | updated on register/wait/inbox; a session is "online" if `last_seen` within 60s |
| created_at | TEXT ISO | |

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

## REST API (JSON; all under `/api`)

| method | path | body / query | returns |
|---|---|---|---|
| GET | `/api/health` | — | `{ ok, uptime_s, sessions_online, messages_total, version }` |
| GET | `/api/sessions` | — | `{ sessions: Session[] }` (online computed) |
| POST | `/api/register` | `{ name, app, role? }` | Session (upsert by name, refreshes last_seen) |
| POST | `/api/send` | `{ from, to, subject?, body }` | `{ message }`; 404 if `to` unknown session |
| GET | `/api/inbox` | `?session=&unread=1&limit=100` | `{ messages: Message[] }`; marks fetched rows `read_at` unless `unread=1` |
| GET | `/api/wait` | `?session=&timeout=30` | long-poll: `{ message }` when one arrives, else `{ message: null }` after timeout (max 60s). Also refreshes last_seen. |
| POST | `/api/ack` | `{ session, ids: number[] }` | `{ acked: number }` |
| GET | `/api/messages` | `?q=&from=&to=&session=&status=&limit=50&offset=0` | `{ messages: Message[], total }` history query for GUI |
| GET | `/api/stats` | — | `{ sessions_total, sessions_online, messages_total, pending, read, acked, by_app: {opencode:n, kilo:n} }` |
| GET | `/api/events` | SSE stream | see below |

**Session object:** `{ id, name, app, role, online: 0|1, last_seen, created_at }`
**Message object:** `{ id, uuid, from_session, from_app, to_session, subject, body, created_at, read_at, acked_at, status }`

### SSE events (`GET /api/events`)

Event `data` is always JSON `{ type, ... }`:

- `hello` — `{ type:"hello", stats }` on connect
- `message` — `{ type:"message", message }` — new message sent
- `session` — `{ type:"session", session }` — session registered/updated
- `status` — `{ type:"status", stats, online: string[] }` every 15 s (heartbeat + auto-refresh data)
- reconnect: client must auto-reconnect with backoff and re-fetch `/api/stats` + `/api/sessions` on `hello`.

## MCP tools (identical semantics over HTTP transport and stdio bridge)

| tool | input | result |
|---|---|---|
| `bus_register` | `{ name, app, role? }` | Session object + `{ pending: n }` |
| `bus_send` | `{ from, to, subject?, body }` | `{ ok: true, message }` |
| `bus_inbox` | `{ session, unread_only?, limit? }` | `{ messages: [] }`, marks read |
| `bus_wait` | `{ session, timeout_s? }` | `{ message }` or `{ message: null }` (long-poll, ≤60 s) |
| `bus_ack` | `{ session, ids: number[] }` | `{ acked: n }` |
| `bus_sessions` | `{}` | `{ sessions: Session[] }` |

All tools return errors as MCP tool errors (message string), not crashes.

## GUI requirements

- Served at `/` (static files from `gui/`).
- **No manual refresh ever:** live data via SSE with auto-reconnect + polling fallback (every 5 s) if SSE drops.
- **Status indicator** (always visible, top bar): daemon health dot (green = SSE connected, yellow = reconnecting/polling fallback, red = unreachable), sessions-online count, total messages, unread count for the selected session.
- **Views:**
  1. **Live** — streaming feed of messages as they happen (newest on top), sessions list with online badges.
  2. **History** — filterable table (search text, from, to, status, date range), click a message to see full body; "conversation view" grouping messages between two sessions in order.
  3. **Sessions** — all known sessions, app, role, online status, last seen, message counts.
- Vanilla HTML/CSS/JS only — no frameworks, no build step.
- Dark theme, readable monospace for message bodies.

## Ground rules

- Local-only binding; never expose on 0.0.0.0.
- No secrets in code or logs.
- All timestamps ISO-8601 UTC.
- `data/` is gitignored.
