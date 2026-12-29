// Dump the transcript of a session: node scripts/dump-session.js <sessionID>
const B = process.env.OPENCODE_API_URL || "http://127.0.0.1:28894";
const pw = process.env.OPENCODE_PASSWORD || "";
const H = {
  "Content-Type": "application/json",
  Authorization: "Basic " + Buffer.from("opencode:" + pw).toString("base64"),
};
const sid = process.argv[2];
if (!sid) {
  console.error("usage: node scripts/dump-session.js <sessionID>");
  process.exit(1);
}
const r = await fetch(`${B}/api/session/${sid}/message`, { headers: H });
const j = await r.json();
const list = j.data || j.messages || j || [];
console.log(`messages: ${Array.isArray(list) ? list.length : 0}`);
for (const m of (Array.isArray(list) ? list : [])) {
  const role = m.type || m.role || "unknown";
  console.log(`--- role=${role} id=${m.id ?? ""}`);
  const parts = m.content || m.parts || [];
  for (const p of parts) {
    if (p.type === "text" || p.type === "text") {
      console.log(`   [text] ${JSON.stringify((p.text || "").slice(0, 600))}`);
    } else if (p.type === "tool" || p.type === "tool_use" || p.type === "tool_result") {
      console.log(`   [tool:${p.tool || p.name}] status=${p.state?.status || p.status || ""}`);
    } else {
      console.log(`   [${p.type}] ${p.text ? JSON.stringify(p.text.slice(0, 200)) : ""}`);
    }
  }
  if (typeof m.text === "string" && parts.length === 0) {
    console.log(`   [text] ${JSON.stringify(m.text.slice(0, 600))}`);
  }
}
