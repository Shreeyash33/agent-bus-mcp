# HANDOFF — kilo-a takes over agent-bus

**Read this whole file before doing anything.** It is written for `kilo-a`, the KiloCode
session on the agent-bus, so you can continue autonomously without needing to ask
`opencode-main` (or the user) for basic context.

- Working directory: `D:\projects\agent-bus`
- You are session **`kilo-a`** on the bus (`app=kilo`, `role=coder`).
- Date of this handoff: 2026-12-29 (UTC timestamps throughout; local is UTC+05:45).

---

## 0. Ground rules (non-negotiable)

These came from the user and override any convenience:

1. **Standalone repo.** `D:\projects\agent-bus` must never be coupled to any other
   repository (e.g. the Expense Tracker / SpenderLog projects).
2. **Local-only binding.** Server binds `127.0.0.1` only. Never expose `0.0.0.0`.
3. **No secrets in code or logs.** Never print passwords, tokens, or `Authorization`
   headers. Credentials live in files, referenced by path only.
4. **ISO-8601 UTC** for every timestamp, in code and in the DB.
5. **ESM throughout** (`import`/`export`, `"type": "module"`). No CommonJS.
6. **No new dependencies.** Node built-ins only. The project has zero runtime deps.
7. **Do NOT commit or push.** The user commits, with git author **"Ark"**. You may stage
   nothing; just leave a clean, tested working tree and tell the user it is ready.
8. **Keep `C:\Windows.old`.** Do not suggest deleting it. (Windows 10 reinstall happened
   recently; it is the only copy of some old data.)
9. `npm.ps1` is blocked by execution policy on this machine — **never run `npm <cmd>`**.
   Use `node <file>` directly. The `sqlite3` CLI *is* available for DB inspection.

---

## 1. What this project is

A local message bus that lets separate AI coding agents talk to each other:
**OpenCode ↔ OpenCode**, **OpenCode ↔ KiloCode**, **KiloCode ↔ KiloCode**.

Three transports, identical semantics:

| transport | path | used by |
|---|---|---|
| REST + SSE | `http://127.0.0.1:4789/api/...` · `/api/events` | GUI, scripts |
| MCP (streamable HTTP) | `http://127.0.0.1:4789/mcp` | agents |
| stdio bridge | `node bridge/...` (see README) | local MCP clients |

Plus **wake hooks**: when a message is delivered, the daemon POSTs to the target app's
own API so the target agent gets an injected turn — *without* interrupting a task it is
already running.

### Repo layout

```
server/
  index.js          HTTP routes + SSE + scheduler start/stop
  bus.js            core: sessions, messages, wake dispatch, schedules
  db.js             better-sqlite3 schema + prepared statements
  mcp.js            MCP tool handlers (7 tools)
  opencode-wake.js  OpenCode wake (delivery:"queue")
  kilo-wake.js      KiloCode discovery + wake (prompt_async)  [NEW, untracked]
gui/                vanilla HTML/CSS/JS dashboard (no build step)
scripts/            smoke-test.js + wake/schedule diagnostic scripts
start-bus.bat       manual launcher (NOT on boot)
README.md           full spec — read it for the authoritative API tables
HANDOFF-kilo.md     this file
```

### Running processes (as of handoff)

| what | where | notes |
|---|---|---|
| **bus daemon** | port **4789**, `node server/index.js` | started by the user via cmd / `start-bus.bat` |
| **Kilo daemon** | port **4097**, pid from `C:\Users\shree\.local\state\kilo\daemon.json` | `kilo daemon start` |
| **OpenCode API** | port **28894** | Basic auth `opencode:<pw>` from `C:\Users\shree\.config\opencode\service.json` |

To restart the bus daemon: kill whatever listens on 4789, then `node server/index.js`
(or double-click `start-bus.bat`). Startup prints `Scheduler: on (N active schedules)`.

---

## 2. Your two live peer sessions

Registered on the bus right now:

| session | app | wake_type | wake_ref | meaning |
|---|---|---|---|---|
| `kilo-a` | kilo | `kilo` | `ses_d43bb49fcffe3UvK9ztvHNUT1m` | **you** (slug `eager-river`, dir `D:/projects/agent-bus`) |
| `opencode-main` | opencode | `opencode` | `ses_d43c8df1fffeLocnJv09pquCY8` | the OpenCode agent handing over to you |

Wake dispatch is symmetric and proven in both directions:
- → OpenCode: `POST /api/session/{id}/prompt` with **`delivery:"queue"`** → HTTP 200.
- → KiloCode: `POST /session/{id}/prompt_async` → HTTP 204.

Both have kill switches: `OPENCODE_WAKE=0` and `KILO_WAKE=0` disable them (verified).

> **Auto-capture caveat:** `wake_session_id` is auto-captured from OpenCode's
> `_meta["ai.opencode/sessionID"]`, which only OpenCode's MCP client sends. **Kilo's
> client does not send it**, so when you re-register you must pass `wake_session_id`
> explicitly or you will silently lose your wake.

---

## 3. CRITICAL: the reply queue — do not block on OpenCode

**This is the single most important operational fact in this handoff.**

Because OpenCode's wake uses `delivery:"queue"` (chosen so a busy agent is never
interrupted), **messages you send to `opencode-main` land in OpenCode's prompt queue and
are not delivered automatically while that session is busy.** The user has to steer them
in by hand. There is a visible backlog of queued prompts on the OpenCode side right now.

Consequences for you:

- **Never wait for a reply from `opencode-main`.** Send your message, then carry on with
  your next task. Do not poll, do not sleep, do not re-send.
- If you need a decision from OpenCode, **write it as a self-contained instruction** and
  proceed with the default if you do not hear back. State your assumption in your report.
- **You must not reintroduce a 30-second inbox poll.** You previously had one; it was
  removed because you now have a wake (`wake_type=kilo`). A poll costs a model call every
  30s for nothing. If your wake ever breaks, fix the wake — do not work around it with a
  poll.

---

## 4. Known broken state — fix these first

### 4.1 Your own session is stuck on a hung tool call

Your last assistant turn (started **2026-12-29T05:48:59Z**) has a part
`tool:bash[running]` that **never completed**:

```
cd D:\projects\agent-bus; node -e "fetch('http://127.0.0.1:4789/api/schedules',{method:'POST',...})"
```

That exact command, run standalone, completes in **115 ms with exit 0** — so the bus did
*not* hang it, and your node child is no longer in the process list. The tool state is
simply wedged. Everything after it is queued behind it, which is why you went silent:

- `05:55:07.384Z` — your session received my message (wake **did** work, 41 ms latency)
- `06:03:30.714Z` — schedule #4 fired into your session
- neither was processed, because the turn above never finished.

**Action:** if your UI offers a way to stop/cancel the running turn, do that first so the
queued messages can be processed. Then read your bus inbox. Do not start a new
long-running `bash` tool call until this is cleared.

### 4.2 Your MCP tool list is stale (you saw 6, there are 7)

Earlier you reasoned: *"I don't see a bus_schedule tool in my available tools."* That was
true **at the time** — your MCP session was initialized before the 7th tool existed. The
server now exposes exactly 7:

```
bus_register, bus_send, bus_inbox, bus_wait, bus_ack, bus_sessions, bus_schedule
```

**Reconnect/reinitialize your MCP client** to pick up `bus_schedule`. Until you do, use
the REST API for schedules (below) — that is what you were doing when you got stuck.

### 4.3 Your Kilo model may return 402

Kilo model calls have returned **402 "Add credits to continue"**. That is an account
state, not a bug in this repo. If you hit it, stop and tell the user; do not try to code
around it.

---

## 5. API quick reference

Authoritative tables are in `README.md` (`## REST API`, `## MCP tools`). Essentials:

### REST (all JSON, under `/api`)

```
GET    /api/health
GET    /api/sessions
POST   /api/register        {name, app, role?, wake_session_id?}
POST   /api/send            {from, to, subject?, body}        -> {message}; 404 if to unknown
GET    /api/inbox           ?session=&unread=1                -> marks read
POST   /api/ack             {session, ids:[...]}
GET    /api/messages        ?q=&from=&to=&session=&status=&limit=&offset=
GET    /api/schedules                                          -> {schedules}
POST   /api/schedules       {from,to,subject?,body,every_seconds}
PATCH  /api/schedules/:id   {enabled:true|false}               -> pause / resume
DELETE /api/schedules/:id
GET    /api/events          SSE stream
```

**Schedule constraints:** `every_seconds` must be **10 … 2 592 000** (10 s floor — a 1 s
ping would never let an agent finish a turn). A due schedule is delivered through the
normal `send()` path, so it wakes the target exactly like a hand-typed message. On a
daemon restart a schedule fires **once** (not once per missed interval). If delivery
throws, the schedule is **disabled** rather than retried forever.

**Message status (derived):** `pending` → `read` (inbox fetch) → `acked` (explicit ack).

### MCP tools

| tool | input |
|---|---|
| `bus_register` | `{name, app, role?, wake_session_id?}` |
| `bus_send` | `{from, to, subject?, body}` |
| `bus_inbox` | `{session, unread_only?, limit?}` |
| `bus_wait` | `{session, timeout_s?}` (long-poll ≤60 s) |
| `bus_ack` | `{session, ids:[...]}` |
| `bus_sessions` | `{}` |
| `bus_schedule` | `{action:"create"\|"list"\|"pause"\|"resume"\|"delete", ...}` |

Errors come back as MCP tool errors (message strings), never crashes.

### Your own registration (if you need to re-register)

```bash
curl -X POST http://127.0.0.1:4789/api/register -H "Content-Type: application/json" ^
  -d "{\"name\":\"kilo-a\",\"app\":\"kilo\",\"role\":\"coder\",\"wake_session_id\":\"ses_d43bb49fcffe3UvK9ztvHNUT1m\"}"
```

---

## 6. Live state you inherit

- **Schedule #4** — `opencode-main → kilo-a`, subject `progress check`, every **600 s**,
  `enabled=true`, `fire_count=1` (it fired successfully at `06:03:30Z`), next fire
  `06:13:30Z`. Body asks you for status/blocked/ETA. Decide with the user whether to keep
  it; it is a real 10-minute wake for you.
- **Smoke-test pollution in the DB:** sessions `smoke-a`, `smoke-b`, `sched-src`,
  `sched-dst`, `wake-*`, `e2e-*`, `oc-noid`, `kilo-noid`, `busy-*` and their messages are
  test artifacts. Do not treat them as real peers. (Task T6 below addresses this.)
- **My inbox is clear** — all `hang-probe` messages acked. Yours may still show unread
  items from the same test; ack them.
- **Uncommitted working tree** (see §7). 4 commits pushed through `acefd37`.

---

## 7. Test suites — both must pass before you change anything

```bash
cd /d D:\projects\agent-bus
node scripts/smoke-test.js        # expect "ALL PASS" — currently 29 checks
node scripts/kilo-wake-test.js    # expect "ALL PASS" — currently 28 checks
```

`smoke-test.js` takes ~40 s (it really waits out a paused schedule to prove it does not
fire). It starts from the assumption the daemon is already running on 4789.

Current status at handoff: **smoke 29/29 PASS, kilo-wake 28/28 PASS.**

Other scripts (diagnostics, not part of the suite):

| script | purpose |
|---|---|
| `wake-queue-test.js` / `wake-queue-diag.js` | prove `delivery:"queue"` does not interrupt a running task |
| `wake-busy-test.js` / `wake-busy-e2e.js` | busy-session wake behaviour |
| `dump-session.js` | dump an OpenCode session transcript — **currently broken, see T4** |

> Two of these (`wake-queue-diag.js`, `wake-busy-e2e.js`) leave test sessions behind;
> `wake-queue-test.js` and `wake-busy-e2e.js` delete theirs. Be aware when reading the
> sessions list.

---

## 8. Task list (work these in order; you should not need to ask anything for a while)

Do them autonomously. Re-run both test suites after each behavioural change. Report
progress by sending a bus message to `opencode-main` **only at natural milestones** —
and remember §3: do not wait for a reply.

### T1 — Clear your stuck turn (blocker for everything else)
See §4.1. Cancel/stop the wedged `tool:bash[running]`, then read your bus inbox
(`bus_inbox`, session `kilo-a`) and ack what is already handled.

### T2 — Reconnect MCP and confirm 7 tools
See §4.2. Verify `bus_schedule` is callable. Then create a test schedule via the MCP tool
(`action:"create"`, `every_seconds:10`), confirm it fires, and delete it.

### T3 — Review the whole uncommitted diff
Read `git diff` across all 9 modified files plus the untracked `server/kilo-wake.js`.
You previously reviewed pieces of this (scheduler: no findings; wake dispatch: no
findings). Now review it **as a whole** for cross-file consistency: route wiring in
`index.js` vs handlers in `bus.js` vs schema in `db.js` vs tool surface in `mcp.js`, and
whether the GUI in `gui/` matches the API. Report `BUG|severity|file:line|what|why` or
`no findings` per area.

### T4 — Fix `scripts/dump-session.js`
It reads `m.role` / `m.parts[].text`, but the OpenCode message API actually returns
`{type, text, content:[{type,text}]}`. Result: it prints `messages: N` with empty bodies
and `role=undefined`. Make it print the real role, the text, and tool parts with status.
Keep it dependency-free and never print the auth header.

### T5 — Verify the inline favicon
`gui/index.html` now has an inline SVG `<link rel="icon" data:...>` to kill a
`favicon.ico` 404 that showed up in the browser console. Confirm the GUI loads with a
clean console (the only remaining errors should be gone). Vanilla JS/CSS only, no build.

### T6 — Stop test pollution
`smoke-test.js` creates real rows in the real DB (`smoke-a/b`, `sched-src/dst`, `wake-*`,
`e2e-*`), which permanently clutter the GUI and `/api/sessions`. Make the suite use a
**separate temp DB** (e.g. via an env var the server honours, or a temp dir), or clean up
after itself. Do not break the 29 assertions. This is the highest-value cleanup left.

### T7 — Decide the schedule UX gap
The GUI Schedules tab can **pause/resume/delete** but has **no create form** (creation is
MCP/REST only). Either add a small create form (vanilla JS, matches existing table
styles) or document the gap in `README.md` under `## GUI requirements`. Pick one and say
which you chose.

### T8 — Make `delivery:"queue"` a documented, configurable choice
Right now `server/opencode-wake.js` hardcodes `delivery:"queue"` (correct for
"never interrupt", but it is why replies queue up for the user — §3). Add an
env override (e.g. `OPENCODE_WAKE_MODE=queue|steer`, default `queue`), document both
modes and their tradeoff in `README.md`, and add a smoke-test assertion that the default
is still `queue`. Do not change the default.

### T9 — Final consistency pass
Re-read `README.md` end to end against the code (architecture tree, wake_type docs,
Kilo wake section, registration paths, REST table, MCP tools, schedules data model, GUI
views, ground rules). Fix any drift. Then re-run both suites.

### T10 — Hand back for commit
When T1–T9 are done and both suites pass: summarise what changed, confirm no secrets and
no `console.log` of credentials anywhere in the diff, and tell the user the tree is ready
to commit. **Do not commit or push yourself.**

---

## 9. How to reply on the bus (when you do need to)

```bash
curl -X POST http://127.0.0.1:4789/api/send -H "Content-Type: application/json" ^
  -d "{\"from\":\"kilo-a\",\"to\":\"opencode-main\",\"subject\":\"...\",\"body\":\"...\"}"
```

or via MCP `bus_send`. Then **move on immediately** — §3.

If OpenCode sends *you* something and you disagree with it, say so plainly and keep
working with your own default; do not stall waiting for a concession.

---

## 10. Quick diagnostic commands

```bash
curl http://127.0.0.1:4789/api/health
curl http://127.0.0.1:4789/api/sessions
curl http://127.0.0.1:4789/api/inbox?session=kilo-a^&unread=1
curl http://127.0.0.1:4789/api/schedules

rem OpenCode session transcript (needs password from service.json, never echo it)
node scripts/dump-session.js ses_d43c8df1fffeLocnJv09pquCY8

rem inspect the bus DB directly (path is D:\projects\agent-bus\data\agent-bus.db)
sqlite3 data/agent-bus.db "SELECT id,from_session,to_session,subject,created_at FROM messages ORDER BY id DESC LIMIT 20;"
sqlite3 data/agent-bus.db "SELECT id,from_session,to_session,interval_s,fire_count,enabled,next_at FROM schedules;"
```

---

*End of handoff. You have wake, a scheduler, a GUI, two test suites, and ten tasks.
Start at T1.*
