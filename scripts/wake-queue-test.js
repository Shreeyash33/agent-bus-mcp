// Does `delivery` accept "queue" so a wake does NOT interrupt a running task?
// OpenCode's binary exposes Session.steerInbox / Session.queueInbox /
// Session.cancelInbox — steer injects into the CURRENT turn (interrupts),
// queue waits for it to finish. Default appears to be "steer".
// Run: node scripts/wake-queue-test.js   (needs OPENCODE_PASSWORD)
const B = process.env.OPENCODE_API_URL || "http://127.0.0.1:28894";
const H = {
  "Content-Type": "application/json",
  Authorization:
    "Basic " + Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || "")).toString("base64"),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (n, c, d = "") => {
  console.log(`${c ? "PASS" : "FAIL"}  ${n}${c || !d ? "" : ` -- ${d}`}`);
  if (!c) failures++;
};
let failures = 0;

async function call(path, body, method = "POST") {
  const res = await fetch(B + path, {
    method,
    headers: H,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await res.text();
  let data = null;
  try { data = JSON.parse(t); } catch {}
  return { status: res.status, data, raw: t };
}

const created = await call("/api/session", {});
const sid = created.data?.data?.id;
if (!sid) { console.log("create failed:", created.raw.slice(0, 300)); process.exit(1); }
console.log("session:", sid);

// Long task A
const pA = call(`/api/session/${sid}/prompt`, {
  text:
    "TASK-A: Count slowly from 1 to 15, one number per line. " +
    "When you reach 15 write the exact line: TASK-A-COMPLETE",
});
await sleep(1500);

// Wake B with explicit delivery=queue (the non-interrupting mode)
const pB = await call(`/api/session/${sid}/prompt`, {
  text: "TASK-B: reply with exactly the word: B-RECEIVED",
  delivery: "queue",
});
console.log("wake B (delivery=queue) ->", pB.status,
  "reported delivery:", pB.data?.data?.delivery);

const rA = await pA;
console.log("A returned:", rA.status);

await sleep(10000);
const info = await call(`/api/session/${sid}`, undefined, "GET");
const d = info.data?.data;
console.log("tokens:", JSON.stringify(d?.tokens), "outcome:", d?.outcome);

const msgs = await call(`/api/session/${sid}/message`, undefined, "GET");
let text = "";
for (const m of msgs.data?.data || []) {
  for (const p of m.parts || []) if (p.type === "text") text += (p.text || "") + "\n";
}
const aDone = /TASK-A-COMPLETE/.test(text);
const bDone = /B-RECEIVED/.test(text);
check("task A completed (not interrupted)", aDone, "no TASK-A-COMPLETE in transcript");
check("wake B still delivered", bDone, "no B-RECEIVED in transcript");
check("delivery=queue was honoured",
  pB.data?.data?.delivery === "queue",
  `reported: ${pB.data?.data?.delivery}`);

console.log("\ntranscript tail:\n" + text.slice(-600));
await call(`/api/session/${sid}`, undefined, "DELETE").catch(() => {});
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
