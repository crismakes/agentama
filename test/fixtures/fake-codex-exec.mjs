// Stand-in for `codex exec --json …`: makes a thread with an empty rollout, prints thread.started, and records its argv.
// argv: <sessionsDayDir> <argvLog> …codex exec args
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, log, ...args] = process.argv.slice(2);
const id = `0aaa${Date.now().toString(16)}-0000-7000-8000-000000000000`.slice(0, 36);
appendFileSync(log, JSON.stringify(args) + "\n");
writeFileSync(join(dir, `rollout-2026-12-07T10-00-00-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id } }) + "\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
console.log(JSON.stringify({ type: "turn.completed" }));
