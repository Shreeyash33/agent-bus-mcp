// Verify a bus wake (delivery=queue) leaves a BUSY OpenCode session alone:
//   - the original task reaches its completion marker
//   - the wake is delivered afterward, not injected mid-turn
// Run: OPENCODE_PASSWORD=... node scripts/wake-busy-e2e.js
const BUS = "http://127.0.0.1:4789";
const OC = process.env.OPENCODE_API_URL || "http://127.0.0.1:28894";
const H = {
  "Content-Type": "application/json",
  Authorization:
    "Basic " +
    Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || "")).toString("base64"),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (n, c, d = "") => {
  console.log(`${c ? "PASS" : "FAIL"}  ${n}${c || !d ? "" : ` -- ${d}`}`);
  if (!c) failures++;
};

async function oc(path, body, method = "POST") {
  const res = await fetch(OC + path, {
    method, headers: H,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await res.text();
  let data = null;
  try { data = JSON.parse(t); } catch {}
  return { status: res.status, data, raw: t };
}
async function bus(path, body, method = "POST") {
  const res = await fetch(BUS + path, {
    method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

const created = await oc("/api/session", {});
const sid = created.data?.data?.id;
if (!sid) { console.log("session create failed:", created.raw.slice(0, 300)); process.exit(1); }
console.log("session:", sid);

// Register it on the bus with its OpenCode wake id
await bus("/api/register", {
  name: `busy-${Date.now()}`, app: "opencode", role: "e2e", wake_session_id: sid,
});
const name = (await (await fetch(BUS + "/api/sessions")).json())
  .sessions.find((s) => s.wake_ref === sid)?.name;
console.log("bus session:", name);

// Task A: long-running, must reach its marker
const pA = oc(`/api/session/${sid}/prompt`, {
  text: "TASK-A: Count from 1 to 15, one number per line, then write the exact line: TASK-A-COMPLETE",
});
await sleep(1500);

// Wake through the bus while A is busy — this is the interrupt question
const w = await bus("/api/send", {
  from: "busy-probe", to: name, subject: "wake",
  body: "TASK-B: reply with exactly the word: B-RECEIVED",
});
console.log("bus send:", w.status, "msg:", w.data?.message?.id);

const rA = await pA;
console.log("A returned:", rA.status);

// Give the queued wake time to run after A
await sleep(20000);
const info = await oc(`/api/session/${sid}`, undefined, "GET");
const d = info.data?.data;
console.log("tokens:", JSON.stringify(d?.tokens), "outcome:", d?.outcome);

const msgs = await oc(`/api/session/${sid}/message`, undefined, "GET");
let text = "";
for (const m of msgs.data?.data || []) {
  for (const p of m.parts || []) if (p.type === "text") text += (p.text || "") + "\n";
}
const aDone = /TASK-A-COMPLETE/.test(text);
const bDone = /B-RECEIVED/.test(text);
check("original task A completed (not interrupted)", aDone,
  aDone ? "" : "TASK-A-COMPLETE missing — A was killed");
check("queued wake B was delivered after A", bDone,
  bDone ? "" : "B-RECEIVED missing — wake never ran");

console.log("\ntranscript tail:\n" + text.slice(-700));
await oc(`/api/session/${sid}`, undefined, "DELETE").catch(() => {});
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
