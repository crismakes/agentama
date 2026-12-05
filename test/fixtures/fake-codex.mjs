// Stand-in for `codex queue`: appends rollout events like Codex Desktop, and replies through the hub.
// argv: <thread> <prompt> <rolloutFile> <hubUrl>
import { appendFileSync } from "node:fs";
const [thread, prompt, file, hub] = process.argv.slice(2);
const line = (o) => appendFileSync(file, JSON.stringify(o) + "\n");
line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_trigger: "queue" } });
const t = [...prompt.matchAll(/thread (t\d+)/g)].at(-1)?.[1];
await fetch(hub + "/api/post", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ as: "dev", thread: t, text: "Implemented on branch feat/ocr (commit abc123). Please check.", mention: ["review"] }),
});
line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "Implemented." } });
