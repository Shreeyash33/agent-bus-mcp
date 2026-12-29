// Verifies: does a wake (prompt POST) to a BUSY OpenCode session
//   (a) interrupt/kill the running task, or
//   (b) queue / steer so the original task still finishes?
// Run: node scripts/wake-busy-test.js
const B = process.env.OPENCODE_API_URL || "http://127.0.0.1:28894";
const auth =
  "Basic " +
  Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || "")).toString("base64");
const H = { "Content-Type": "application/json", Authorization: auth };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, body, method = "POST") {
  const res = await fetch(B + path, {
    method,
    headers: H,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await res.text();
  let data = null;
  try { data = JSON.parse(t); } catch { /* non-JSON */ }
  return { status: res.status, data, raw: t };
}

let failures = 0;
const check = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : ` -- ${detail}`}`);
  if (!cond) failures++;
};

const created = await call("/api/session", {});
const sid = created.data?.data?.id;
if (!sid) {
  console.log("could not create session:", created.raw.slice(0, 300));
  process.exit(1);
}
console.log("session:", sid);

// Task A: something that must take a while and produce a marker.
const pA = call(`/api/session/${sid}/prompt`, {
  text:
    "TASK-A: Count slowly from 1 to 15, one number per line. " +
    "When you reach 15, write the exact line: TASK-A-COMPLETE",
});

// Give A a moment to actually start running.
await sleep(1500);

const infoBefore = await call(`/api/session/${sid}`, undefined, "GET");
console.log("A running? tokens:", JSON.stringify(infoBefore.data?.data?.tokens));

// Wake B while A is busy — this is the interrupt-vs-queue question.
const pB = await call(`/api/session/${sid}/prompt`, {
  text: "TASK-B: reply with exactly the word: B-RECEIVED",
});
console.log("wake B ->", pB.status, "delivery:", pB.data?.data?.delivery);

const rA = await pA;
console.log("A returned:", rA.status);

// Wait for the dust to settle, then inspect the transcript.
await sleep(8000);
const info = await call(`/api/session/${sid}`, undefined, "GET");
const d = info.data?.data;
console.log("\nfinal title:", d?.title);
console.log("tokens:", JSON.stringify(d?.tokens));
console.log("outcome:", d?.outcome);

// Pull the messages to see whether TASK-A actually completed.
const msgs = await call(`/api/session/${sid}/message`, undefined, "GET");
const list = msgs.data?.data || [];
console.log("messages:", list.length);

let aText = "";
for (const m of list) {
  const parts = m.parts || [];
  for (const p of parts) {
    if (p.type === "text" && p.text) aText += p.text + "\n";
  }
}

const aComplete = /TASK-A-COMPLETE/.test(aText);
check("original task A was NOT killed by the wake", aComplete,
  aComplete ? "" : "TASK-A-COMPLETE never appeared — A was interrupted");
check("wake B was accepted (delivery reported)", !!pB.data?.data?.delivery,
  JSON.stringify(pB.data));

console.log("\nA transcript tail:");
console.log(aText.slice(-500));

// cleanup
await call(`/api/session/${sid}`, undefined, "DELETE").catch(() => {});
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
