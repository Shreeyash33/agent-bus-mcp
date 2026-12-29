// Smoke test for agent-bus: REST + SSE + MCP handshake.
// Usage: node scripts/smoke-test.js   (server must be running on PORT, default 4789)
import { wakeMode } from '../server/opencode-wake.js';
const BASE = `http://127.0.0.1:${process.env.PORT || 4789}`;

let failures = 0;
const RUN = Date.now(); // unique token so re-runs never match stale rows
function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : ` — ${detail}`}`);
  if (!cond) failures++;
}

async function j(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON ok */ }
  return { status: res.status, data };
}

// Call an MCP tool over the streamable HTTP transport, optionally carrying
// OpenCode's session-id _meta (the auto-capture path under test).
async function mcpCall(tool, args, meta) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const init = await fetch(BASE + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "0" } },
    }),
  });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(BASE + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) },
    }),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`MCP ${res.status}: ${text.slice(0, 200)}`);
  return mcpPayload(text);
}

// The transport may answer as plain JSON or as SSE ("event: message" +
// "data: {...}"), and the tool payload is a JSON string nested inside
// result.content[0].text (so quotes arrive escaped). Decode to the payload
// itself so callers can match on real JSON.
function mcpPayload(raw) {
  let jsonText = raw;
  if (raw.includes("data: ")) {
    jsonText = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6))
      .join("");
  }
  try {
    const rpc = JSON.parse(jsonText);
    const inner = rpc?.result?.content?.[0]?.text;
    return typeof inner === "string" ? inner : jsonText;
  } catch {
    return raw;
  }
}

// --- REST ---
const health = await j("GET", "/api/health");
check("health 200 + ok", health.status === 200 && health.data?.ok === true, JSON.stringify(health));

const r1 = await j("POST", "/api/register", { name: "smoke-a", app: "opencode", role: "tester" });
check("register A", r1.status === 200 && r1.data?.name === "smoke-a", JSON.stringify(r1));
const r2 = await j("POST", "/api/register", { name: "smoke-b", app: "kilo", role: "coder" });
check("register B", r2.status === 200 && r2.data?.name === "smoke-b", JSON.stringify(r2));

const bad = await j("POST", "/api/send", { from: "smoke-a", to: "no-such-session", body: "x" });
check("send to unknown → 404", bad.status === 404, `status ${bad.status}`);

const sent = await j("POST", "/api/send", { from: "smoke-a", to: "smoke-b", subject: "hello", body: `first message ${RUN}` });
check("send A→B", sent.status === 200 && sent.data?.message?.id > 0, JSON.stringify(sent));

const inbox = await j("GET", "/api/inbox?session=smoke-b");
const got = inbox.data?.messages?.find((m) => m.body === `first message ${RUN}`);
check("inbox B receives", inbox.status === 200 && !!got, JSON.stringify(inbox));
check("message marked read after inbox", got?.status === "read" || got?.read_at, JSON.stringify(got));

const ack = await j("POST", "/api/ack", { session: "smoke-b", ids: [got.id] });
check("ack", ack.status === 200 && ack.data?.acked === 1, JSON.stringify(ack));

const hist = await j("GET", "/api/messages?q=first&limit=10");
check("history search", hist.status === 200 && hist.data?.total >= 1, JSON.stringify(hist));

const stats = await j("GET", "/api/stats");
check("stats", stats.status === 200 && stats.data?.messages_total >= 1, JSON.stringify(stats));

const sess = await j("GET", "/api/sessions");
check("sessions list", sess.status === 200 && sess.data?.sessions?.length >= 2, JSON.stringify(sess));

// --- wake_type must mirror app for BOTH opencode and kilo (auto-capture) ---
// MCP _meta auto-capture used to hardcode wake_type='opencode', which sent
// kilo sessions to the OpenCode prompt endpoint. Register without a wake id,
// then touch via a _meta-carrying call, and assert wake_type === app.
try {
  const meta = { "ai.opencode/sessionID": `ses_wake_${RUN}` };
  for (const app of ["opencode", "kilo"]) {
    const name = `wake-${app}-${RUN}`;
    await mcpCall("bus_register", { name, app }, undefined);
    await mcpCall("bus_inbox", { session: name }, meta);
    const list = await j("GET", "/api/sessions");
    const got = list.data?.sessions?.find((s) => s.name === name);
    check(
      `wake_type mirrors app for ${app}`,
      got?.wake_type === app && got?.wake_ref === `ses_wake_${RUN}`,
      JSON.stringify(got)
    );
  }
} catch (e) {
  check("wake_type auto-capture", false, String(e));
}

// long-poll: send while waiting
await new Promise((r) => setTimeout(r, 300));
const waitP = j("GET", "/api/wait?session=smoke-b&timeout=10");
await new Promise((r) => setTimeout(r, 700));
await j("POST", "/api/send", { from: "smoke-a", to: "smoke-b", body: `late message ${RUN}` });
const waited = await waitP;
check("long-poll wait delivers", waited.data?.message?.body === `late message ${RUN}`, JSON.stringify(waited));

// --- SSE ---
try {
  const ctrl = new AbortController();
  const res = await fetch(BASE + "/api/events", { signal: ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 8000;
  let sawHello = false, sawStatus = false;
  while (Date.now() < deadline && !(sawHello && sawStatus)) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value);
    if (buf.includes('"hello"')) sawHello = true;
    if (buf.includes('"status"')) sawStatus = true;
  }
  ctrl.abort();
  check("SSE hello + status events", sawHello && sawStatus, `hello=${sawHello} status=${sawStatus}`);
} catch (e) {
  check("SSE stream", false, String(e));
}

// --- MCP streamable HTTP (initialize handshake) ---
try {
  const initRes = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "0" } },
    }),
  });
  const okInit = initRes.status === 200;
  const sid = initRes.headers.get("mcp-session-id");
  const text = await initRes.text();
  check("MCP initialize 200", okInit, `status ${initRes.status} body ${text.slice(0, 200)}`);
  const notified = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  const listRes = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  const listText = await listRes.text();
  const hasAll = ["bus_register", "bus_send", "bus_inbox", "bus_wait", "bus_ack", "bus_sessions", "bus_schedule"]
    .every((t) => listText.includes(t));
  check("MCP tools/list has 7 tools", listRes.status === 200 && hasAll, listText.slice(0, 300));
} catch (e) {
  check("MCP handshake", false, String(e));
}

// --- schedules: validation, pause/resume, a real fire, delete ---------------
// Proves the "agents ping each other on an interval without the user" feature.
// Always deletes the schedule it creates (finally) so re-runs never clutter the DB.
{
  let sid = null;
  let deleted = false;
  try {
    await j("POST", "/api/register", { name: "sched-src", app: "opencode", role: "tester" });
    await j("POST", "/api/register", { name: "sched-dst", app: "kilo", role: "tester" });

    const badTarget = await j("POST", "/api/schedules",
      { from: "sched-src", to: "no-such-session", body: "x", every_seconds: 60 });
    check("schedule rejects unknown target", badTarget.status === 404, JSON.stringify(badTarget));

    const badIv = await j("POST", "/api/schedules",
      { from: "sched-src", to: "sched-dst", body: "x", every_seconds: 1 });
    check("schedule enforces minimum interval", badIv.status === 400, JSON.stringify(badIv));

    const created = await j("POST", "/api/schedules", {
      from: "sched-src", to: "sched-dst", subject: "ping",
      body: `scheduled ping ${RUN}`, every_seconds: 10,
    });
    sid = created.data?.schedule?.id;
    check("schedule created", created.status === 200 && sid > 0, JSON.stringify(created));

    const listed = await j("GET", "/api/schedules");
    check("schedule listed",
      listed.status === 200 && listed.data?.schedules?.some((s) => s.id === sid),
      JSON.stringify(listed));

    const mcpList = await mcpCall("bus_schedule", { action: "list" });
    check("MCP bus_schedule list", mcpList.includes("schedules"), mcpList.slice(0, 200));

    // Pause, then wait past the interval: it must NOT fire while paused.
    const paused = await j("PATCH", `/api/schedules/${sid}`, { enabled: false });
    check("schedule pause", paused.status === 200 && paused.data?.schedule?.enabled === false,
      JSON.stringify(paused));

    const dstInbox = async () =>
      (await j("GET", "/api/inbox?session=sched-dst&unread=1")).data?.messages || [];
    const seenPing = async () => (await dstInbox()).some((m) => m.body === `scheduled ping ${RUN}`);

    await new Promise((r) => setTimeout(r, 11000));
    check("paused schedule does not fire", !(await seenPing()), "a ping arrived while paused");

    // Resume: next_at is already in the past, so it must fire within a tick or two.
    const resumed = await j("PATCH", `/api/schedules/${sid}`, { enabled: true });
    check("schedule resume", resumed.status === 200 && resumed.data?.schedule?.enabled === true,
      JSON.stringify(resumed));

    let fired = false;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !fired) {
      await new Promise((r) => setTimeout(r, 500));
      fired = await seenPing();
    }
    check("scheduled message delivered", fired, "no ping arrived within 6s of resume");

    // The MCP tool can pause/delete it too.
    const mcpPause = await mcpCall("bus_schedule", { action: "pause", id: sid });
    check("MCP bus_schedule pause", mcpPause.includes('"enabled":false'), mcpPause.slice(0, 200));

    const del = await j("DELETE", `/api/schedules/${sid}`);
    deleted = true;
    check("schedule deleted", del.status === 200 && del.data?.deleted === true, JSON.stringify(del));

    const after = await j("GET", "/api/schedules");
    check("schedule gone after delete",
      !after.data?.schedules?.some((s) => s.id === sid), JSON.stringify(after));
  } catch (e) {
    check("schedules", false, String(e));
  } finally {
    if (sid && !deleted) {
      try { await j("DELETE", `/api/schedules/${sid}`); } catch { /* best-effort cleanup */ }
    }
  }
}

// --- wake mode default: OPENCODE_WAKE_MODE (queue|steer), default queue ---
check("wake mode default is queue", wakeMode() === 'queue', `got ${wakeMode()}`);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
