// Stand-in for a headless agent CLI (exec driver). Reads the delivery on stdin.
// argv[2]: "reply"  → answer the task through the hub API
//          "silent" → just print output (the hub sends it back as the answer)
//          "handoff" → hand the task on to argv[3], print output, end the turn
const mode = process.argv[2] ?? "reply";
const hub = process.env.AGENT_HUB_URL;
const me = process.env.AGENT_HUB_AGENT;
let input = "";
for await (const c of process.stdin) input += c;
const task = [...input.matchAll(/Task #(\d+) from/g)].at(-1)?.[1];
const call = (path, body) =>
  fetch(hub + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
if (mode === "reply" && task) await call(`/api/tasks/${task}/reply`, { as: me, text: `${me} did task ${task}` });
if (mode === "handoff" && task) await call("/api/tasks", { from: me, to: process.argv[3], text: `please help with ${task}` });
const answered = /Reply to your task/.test(input) ? " (after the hand-off)" : "";
console.log(JSON.stringify({ type: "result", result: `${me} finished (${mode})${answered}`, session_id: `sess-${me}` }));
