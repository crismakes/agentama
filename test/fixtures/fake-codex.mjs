// Stand-in for `codex queue`: appends rollout events like Codex Desktop, and answers through the hub.
// argv: <thread> <prompt> <rolloutFile or the folder that holds it> <hubUrl>
import { appendFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const [thread, prompt, where, hub] = process.argv.slice(2);
const file = statSync(where).isDirectory() ? join(where, readdirSync(where).find((n) => n.endsWith(`-${thread}.jsonl`))) : where;
const line = (o) => appendFileSync(file, JSON.stringify(o) + "\n");
line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_trigger: "queue" } });
const task = [...prompt.matchAll(/Task #(\d+) from/g)].at(-1)?.[1];
if (task) {
  await fetch(`${hub}/api/tasks/${task}/reply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ as: "dev", text: `Implemented on branch feat/ocr (commit abc123), in ${thread}.` }),
  });
}
line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "Implemented." } });
