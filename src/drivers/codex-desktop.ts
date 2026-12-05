import { spawn } from "node:child_process";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DriverFactory, TurnResult } from "./types.js";

/**
 * EXPERIMENTAL. Drives a thread that is open in Codex Desktop.
 *
 * - send: `codex queue --thread <id> --resume --message <text>` puts the message on the thread's local
 *   queue (~/.codex/queue_1.sqlite). Codex Desktop drains it only for threads it has loaded: if the thread is
 *   not open in Desktop the message just waits, and `codex queue` still exits 0 (the `--resume` failure is
 *   only a warning). The driver therefore notifies the human when no turn starts within `pickup_timeout_ms`.
 * - completion: tails ~/.codex/sessions/** /rollout-*-<id>.jsonl for task_started / task_complete /
 *   turn_aborted. An abort that is immediately followed by a child turn (`parent_turn_id` = the aborted turn)
 *   is a hand-off, not the end of the turn.
 *
 * Verified against Codex Desktop (ChatGPT.app, codex-cli 0.173.0-alpha.4.1); see test/fixtures/codex-rollout-desktop.jsonl.
 * Both the queue command and the rollout format are Codex internals and may change between versions.
 * Options: session (thread id, required), codex_home, queue_command (argv; {session} and {prompt} tokens),
 * poll_ms, pickup_timeout_ms (default 20000), abort_grace_ms (default 3000).
 */

export interface RolloutEvent {
  kind: "started" | "complete" | "aborted";
  output?: string;
  turnId?: string;
  parentTurnId?: string;
  trigger?: string;
  reason?: string;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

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
    const turnId = str(c.turn_id);
    if (c.type === "task_started") {
      const attr = c.turn_attribution ?? {};
      return {
        kind: "started",
        turnId,
        parentTurnId: str(attr.parent_turn_id),
        trigger: str(attr.turn_trigger) ?? str(c.turn_trigger),
      };
    }
    if (c.type === "task_complete") {
      return { kind: "complete", turnId, output: str(c.last_agent_message) ?? str(c.lastAgentMessage) };
    }
    if (c.type === "turn_aborted") return { kind: "aborted", turnId, reason: str(c.reason) };
  }
  return null;
}

export interface TrackerSink {
  turnStarted(): void;
  turnCompleted(result?: TurnResult): void;
  /** A delivered message has not started a turn within the pickup timeout. */
  stalled(waitedMs: number): void;
}

/** Turns rollout events (plus the clock) into hub turn signals. Pure: no I/O, no timers. */
export class RolloutTracker {
  private pendingAbort: { turnId?: string; reason?: string; at: number } | null = null;
  private awaitingSince: number | null = null;
  private stallReported = false;

  constructor(
    private sink: TrackerSink,
    private opts: { abortGraceMs: number; pickupTimeoutMs: number },
  ) {}

  /** A message is being queued; a turn should start soon. Call before queueing, so a quick start is not missed. */
  delivered(now: number) {
    this.awaitingSince = now;
    this.stallReported = false;
  }

  /** Queueing failed: nothing to wait for. */
  undelivered() {
    this.awaitingSince = null;
  }

  event(ev: RolloutEvent, now: number) {
    if (ev.kind === "started") {
      this.awaitingSince = null;
      if (this.pendingAbort) {
        const handOff = ev.parentTurnId && ev.parentTurnId === this.pendingAbort.turnId;
        if (handOff) {
          this.pendingAbort = null; // same logical turn continues in a child turn
          return;
        }
        this.flushAbort();
      }
      this.sink.turnStarted();
    } else if (ev.kind === "complete") {
      if (this.pendingAbort) this.flushAbort();
      this.sink.turnCompleted({ output: ev.output });
    } else {
      if (this.pendingAbort) this.flushAbort();
      this.pendingAbort = { turnId: ev.turnId, reason: ev.reason, at: now };
    }
  }

  /** Call regularly: settles aborts that were not handed off and reports stalled deliveries. */
  tick(now: number) {
    if (this.pendingAbort && now - this.pendingAbort.at >= this.opts.abortGraceMs) this.flushAbort();
    if (this.awaitingSince != null && !this.stallReported && now - this.awaitingSince >= this.opts.pickupTimeoutMs) {
      this.stallReported = true;
      this.sink.stalled(now - this.awaitingSince);
    }
  }

  private flushAbort() {
    const a = this.pendingAbort!;
    this.pendingAbort = null;
    this.sink.turnCompleted({ error: `Codex turn ${a.reason ?? "aborted"}` });
  }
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

  const tracker = new RolloutTracker(
    {
      turnStarted: () => ctx.turnStarted(),
      turnCompleted: (r) => ctx.turnCompleted(r),
      stalled: (ms) => {
        const link = `codex://threads/${thread()}`;
        ctx.log(`queued message not picked up after ${Math.round(ms / 1000)}s; open ${link}`);
        ctx.notify(
          `agent-hub: ${ctx.agentId} has not started`,
          `The message is queued, but Codex Desktop only runs it once the thread is open there. Open ${link}`,
        );
      },
    },
    {
      abortGraceMs: Number(cfg.abort_grace_ms ?? Math.max(3000, 2 * pollMs)),
      pickupTimeoutMs: Number(cfg.pickup_timeout_ms ?? 20_000),
    },
  );

  /** Locate the rollout file; start reading at its end (only events from now on). */
  const locate = (force = false) => {
    if (file) return;
    if (!force && Date.now() - lastScan < 15_000) return;
    lastScan = Date.now();
    file = findRollout(join(codexHome, "sessions"), thread());
    if (!file) return;
    offset = statSync(file).size;
    partial = "";
    ctx.log(`watching ${file}`);
  };

  const read = () => {
    if (!file) return;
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
      if (ev) tracker.event(ev, Date.now());
    }
  };

  const poll = () => {
    try {
      if (!file) locate();
      else read();
    } catch (e) {
      ctx.log(`rollout watch error: ${(e as Error).message}`);
      file = undefined;
    }
    tracker.tick(Date.now());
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
      // Find the file before queueing, so a fast turn's events are not skipped by "start at the end".
      try {
        locate(true);
        read();
      } catch (e) {
        ctx.log(`rollout watch error: ${(e as Error).message}`);
        file = undefined;
      }
      const tpl = Array.isArray(cfg.queue_command)
        ? (cfg.queue_command as unknown[]).map(String)
        : ["codex", "queue", "--thread", "{session}", "--resume", "--message", "{prompt}"];
      const argv = tpl.map((t) => t.replace("{session}", id).replace("{prompt}", text));
      tracker.delivered(Date.now());
      let stderr: string;
      try {
        stderr = await new Promise<string>((resolve, reject) => {
          const p = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "ignore", "pipe"] });
          let err = "";
          p.stderr!.on("data", (d) => (err += d));
          p.on("error", reject);
          p.on("close", (code) => (code === 0 ? resolve(err) : reject(new Error(`codex queue exited ${code}: ${err.trim().slice(-300)}`))));
        });
      } catch (e) {
        tracker.undelivered();
        throw e;
      }
      // Expected with Codex Desktop: it is not a daemon `--resume` can reach; it drains the queue itself.
      const warn = stderr.split("\n").find((l) => /could not resume/i.test(l));
      if (warn) ctx.log(warn.trim());
    },
  };
};
