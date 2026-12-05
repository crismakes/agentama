import { spawn } from "node:child_process";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DriverFactory, TurnResult } from "./types.js";

/**
 * EXPERIMENTAL. Drives a thread that is open in Codex Desktop.
 *
 * - send: `codex queue --thread <id> --resume --message <text>` puts the message on the thread's local
 *   queue; the running Codex Desktop picks it up (no "active writer" conflict, unlike `codex exec resume`).
 * - completion: tails ~/.codex/sessions/** /rollout-*-<id>.jsonl and watches for task_started / task_complete.
 *
 * Both the queue command and the rollout format are Codex internals and may change between versions.
 * Options: session (thread id, required), codex_home, queue_command (argv; {session} and {prompt} tokens).
 */

export interface RolloutEvent {
  kind: "started" | "complete";
  output?: string;
}

/** Parse one rollout line. Tolerant of where the event type sits in the record. */
export function parseRolloutLine(line: string): RolloutEvent | null {
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const candidates = [obj, obj?.payload, obj?.msg, obj?.payload?.msg, obj?.event];
  for (const c of candidates) {
    if (!c || typeof c !== "object") continue;
    if (c.type === "task_started") return { kind: "started" };
    if (c.type === "task_complete") {
      const out = c.last_agent_message ?? c.lastAgentMessage;
      return { kind: "complete", output: typeof out === "string" ? out : undefined };
    }
  }
  return null;
}

export function findRollout(dir: string, threadId: string, depth = 0): string | undefined {
  if (depth > 6) return undefined;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  // Newest-looking first: session folders are dated (YYYY/MM/DD).
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(`-${threadId}.jsonl`)) return p;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = findRollout(join(dir, e.name), threadId, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

export const codexDesktop: DriverFactory = (ctx) => {
  const cfg = ctx.config;
  const codexHome = String(cfg.codex_home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"));
  const pollMs = Number(cfg.poll_ms ?? 1500);
  let file: string | undefined;
  let offset = 0;
  let partial = "";
  let lastScan = 0;
  let timer: NodeJS.Timeout | null = null;

  const thread = () => {
    const s = ctx.getSession();
    if (!s) throw new Error(`codex-desktop agent "${ctx.agentId}" needs "session" (the Codex thread id)`);
    return s;
  };

  const poll = () => {
    try {
      if (!file) {
        if (Date.now() - lastScan < 15_000) return;
        lastScan = Date.now();
        file = findRollout(join(codexHome, "sessions"), thread());
        if (!file) return;
        offset = statSync(file).size; // only events from now on
        ctx.log(`watching ${file}`);
        return;
      }
      const size = statSync(file).size;
      if (size < offset) offset = 0;
      if (size === offset) return;
      const fd = openSync(file, "r");
      const buf = Buffer.alloc(size - offset);
      readSync(fd, buf, 0, buf.length, offset);
      closeSync(fd);
      offset = size;
      const lines = (partial + buf.toString("utf8")).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        const ev = parseRolloutLine(line);
        if (ev?.kind === "started") ctx.turnStarted();
        if (ev?.kind === "complete") ctx.turnCompleted({ output: ev.output } satisfies TurnResult);
      }
    } catch (e) {
      ctx.log(`rollout watch error: ${(e as Error).message}`);
      file = undefined;
    }
  };

  return {
    capabilities: { pushes: true, detectsCompletion: true },
    start() {
      lastScan = 0;
      timer = setInterval(poll, pollMs);
      timer.unref?.();
      poll();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
    async send(text) {
      const id = thread();
      const tpl = Array.isArray(cfg.queue_command)
        ? (cfg.queue_command as unknown[]).map(String)
        : ["codex", "queue", "--thread", "{session}", "--resume", "--message", "{prompt}"];
      const argv = tpl.map((t) => t.replace("{session}", id).replace("{prompt}", text));
      await new Promise<void>((resolve, reject) => {
        const p = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        p.stderr!.on("data", (d) => (err += d));
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`codex queue exited ${code}: ${err.trim().slice(-300)}`))));
      });
      if (!file) {
        lastScan = 0;
        poll();
      }
    },
  };
};
