// Diagnostic: what actually happens when a wake hits a BUSY OpenCode session?
// Does NOT delete the session, and inspects the inbox (queued items) as well
// as delivered messages.
// Run: OPENCODE_PASSWORD=... node scripts/wake-queue-diag.js
const OC = process.env.OPENCODE_API_URL || "http://127.0.0.1:28894";
const H = {
  "Content-Type": "application/json",
  Authorization:
    "Basic " +
    Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || "")).toString("base64"),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const dump = async (label, sid) => {
  const inb = await oc(`/api/session/${sid}/inbox`, undefined, "GET");
  const items = inb.data?.data ?? inb.data ?? [];
  console.log(`  [${label}] inbox: ${Array.isArray(items) ? items.length : JSON.stringify(inb.raw).slice(0,150)}`);
  for (const it of Array.isArray(items) ? items : []) {
    console.log(`      id=${it.id} delivery=${it.delivery} type=${it.type} text=${JSON.stringify(String(it.payload?.text||"").slice(0,80))}`);
  }
  const msgs = await oc(`/api/session/${sid}/message`, undefined, "GET");
  const list = msgs.data?.data ?? [];
  console.log(`  [${label}] messages: ${list.length}`);
  for (const m of list) {
    const txt = (m.parts || []).filter(p => p.type === "text").map(p => p.text).join(" ");
    console.log(`      role=${m.role} ${JSON.stringify(txt.slice(0,140))}`);
  }
};

const created = await oc("/api/session", {});
const sid = created.data?.data?.id;
if (!sid) { console.log("create failed:", created.raw.slice(0, 300)); process.exit(1); }
console.log("session:", sid, "\n");

// Task A
const pA = oc(`/api/session/${sid}/prompt`, {
  text: "TASK-A: Output the numbers 1 through 12, each on its own line. After 12, output the exact line: TASK-A-COMPLETE",
});
console.log("A fired");
await sleep(2000);
await dump("A running", sid);

// Wake B with queue
const pB = await oc(`/api/session/${sid}/prompt`, {
  text: "TASK-B: reply with exactly the word: B-RECEIVED",
  delivery: "queue",
});
console.log("\nB queued ->", pB.status, "delivery:", pB.data?.data?.delivery, "id:", pB.data?.data?.id);
await dump("after B queued", sid);

const rA = await pA;
console.log("\nA returned:", rA.status);

// Poll until both settle (max 90s)
for (let i = 0; i < 30; i++) {
  await sleep(3000);
  const inb = await oc(`/api/session/${sid}/inbox`, undefined, "GET");
  const items = inb.data?.data ?? [];
  const msgs = await oc(`/api/session/${sid}/message`, undefined, "GET");
  const list = msgs.data?.data ?? [];
  const text = list.map(m => (m.parts || []).filter(p => p.type === "text").map(p => p.text).join(" ")).join("\n");
  const aDone = /TASK-A-COMPLETE/.test(text);
  const bDone = /B-RECEIVED/.test(text);
  process.stdout.write(`  t+${(i+1)*3}s inbox=${Array.isArray(items)?items.length:"?"} msgs=${list.length} A=${aDone} B=${bDone}\n`);
  if (aDone && bDone) break;
}

console.log("\n=== FINAL ===");
await dump("final", sid);
const info = await oc(`/api/session/${sid}`, undefined, "GET");
console.log("tokens:", JSON.stringify(info.data?.data?.tokens), "outcome:", info.data?.data?.outcome, "title:", info.data?.data?.title);
console.log("\nSESSION KEPT for inspection:", sid);
