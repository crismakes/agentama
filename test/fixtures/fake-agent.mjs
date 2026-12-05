// Stand-in for a headless agent CLI (exec driver). Reads the digest on stdin.
// argv[2]: "reply"  → post a reply via the hub API, mentioning the last sender
//          "silent" → just print output (the hub relays it)
//          "submit" → submit to the open parallel round
//          "conclude" → post a CONCLUSION
const mode = process.argv[2] ?? "reply";
const hub = process.env.AGENT_HUB_URL;
const me = process.env.AGENT_HUB_AGENT;
let input = "";
for await (const c of process.stdin) input += c;
const thread = [...input.matchAll(/thread (t\d+)/g)].at(-1)?.[1];
const sender = [...input.matchAll(/#\d+ (\S+?)(?: →|:)/g)].at(-1)?.[1];
const call = (path, body) =>
  fetch(hub + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
if (mode === "reply") await call("/api/post", { as: me, thread, text: `${me} got it`, mention: [sender] });
if (mode === "submit") await call("/api/submit", { as: me, thread, text: `${me}'s independent answer` });
if (mode === "conclude") await call("/api/post", { as: me, thread, text: "CONCLUSION: looks good, ready to merge" });
console.log(JSON.stringify({ type: "result", result: `${me} finished (${mode})`, session_id: `sess-${me}` }));
