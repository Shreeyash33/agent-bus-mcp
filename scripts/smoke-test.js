// Smoke test for agent-bus: REST + SSE + MCP handshake.
// Usage: node scripts/smoke-test.js   (server must be running on PORT, default 4789)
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
  const hasAll = ["bus_register", "bus_send", "bus_inbox", "bus_wait", "bus_ack", "bus_sessions"]
    .every((t) => listText.includes(t));
  check("MCP tools/list has 6 tools", listRes.status === 200 && hasAll, listText.slice(0, 300));
} catch (e) {
  check("MCP handshake", false, String(e));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
