import { spawn } from "node:child_process";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexThreadInfo, codexThreadKnown, recentCodexThreads } from "../discover.js";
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
 * - new conversation: `codex exec --json -C <folder>` opens a thread and runs one short turn in which the agent
 *   reads its agentama instructions (threads made this way show up in Codex Desktop, verified 2026-12-07). Desktop is
 *   then asked to load it (`open -g codex://threads/<id>`), and the task is queued into it as usual. Model and
 *   reasoning effort follow the current thread.
 * Options: session (thread id, required), codex_home, queue_command (argv; {session} and {prompt} tokens),
 * exec_command (argv prefix for `codex exec`), open_command (argv; {session} token; [] to skip),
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

/** A turn is running in this rollout: its last turn event is a start. Reads only the end of the file. */
export function rolloutTurnOpen(file: string, tailBytes = 256 * 1024): boolean {
  let text: string;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - tailBytes);
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
    if (start > 0) text = text.slice(text.indexOf("\n") + 1); // drop the cut-off first line
  } catch {
    return false;
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const ev = parseRolloutLine(lines[i]);
    if (ev) return ev.kind === "started";
  }
  return false;
}

/** Codex threads with a turn running now, most recent activity first. */
export function runningCodexThreads(codexHome: string, now = Date.now(), windowMs = 15 * 60_000): string[] {
  return recentCodexThreads(codexHome, now - windowMs)
    .filter((t) => {
      const file = t.rollout ?? findRollout(join(codexHome, "sessions"), t.id);
      return !!file && rolloutTurnOpen(file);
    })
    .map((t) => t.id);
}

/** Run a command; resolve with its stdout. */
function run(argv: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout!.on("data", (d) => (stdout += d));
    p.stderr!.on("data", (d) => (stderr += d));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${argv[0]} exited ${code}: ${(stderr || stdout).trim().slice(-300)}`));
    });
  });
}

/** The thread id from `codex exec --json` output (`{"type":"thread.started","thread_id":…}`). */
export function threadStarted(stdout: string): string | undefined {
  for (const line of stdout.split("\n")) {
    try {
      const o = JSON.parse(line);
      if (o?.type === "thread.started" && typeof o.thread_id === "string") return o.thread_id;
    } catch {
      /* not JSON */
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
  /** The thread the rollout state above belongs to: the agent may move to another one. */
  let watching: string | undefined;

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
          `agentama: ${ctx.agentId} has not started`,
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
    if (watching !== ctx.getSession()) {
      watching = ctx.getSession();
      file = undefined;
      force = true;
    }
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
    if (!ctx.getSession()) return; // no conversation chosen yet: nothing to watch
    try {
      if (!file || watching !== ctx.getSession()) locate();
      else read();
    } catch (e) {
      ctx.log(`rollout watch error: ${(e as Error).message}`);
      file = undefined;
    }
    tracker.tick(Date.now());
  };

  const send = async (text: string) => {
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
  };

  return {
    capabilities: { pushes: true, detectsCompletion: true },
    send,
    async folderOf(session) {
      return codexThreadInfo(codexHome, session).cwd;
    },
    async hasConversation(session) {
      return !!codexThreadKnown(codexHome, session) || !!findRollout(join(codexHome, "sessions"), session);
    },
    async runningConversations() {
      return runningCodexThreads(codexHome);
    },
    async openConversation({ text, intro, folder, title }) {
      const cur = ctx.getSession();
      const like = cur ? codexThreadInfo(codexHome, cur) : {};
      const prompt =
        `${title}\n\n${intro}\n\n` +
        "agentama opened this conversation for one task, which comes in the next message. For now, reply with just: ready";
      const exec = Array.isArray(cfg.exec_command) ? (cfg.exec_command as unknown[]).map(String) : ["codex", "exec"];
      const argv = [
        ...exec,
        "--json",
        "--skip-git-repo-check",
        ...(folder ? ["-C", folder] : []),
        ...(like.model ? ["-m", like.model] : []),
        ...(like.effort ? ["-c", `model_reasoning_effort="${like.effort}"`] : []),
        prompt,
      ];
      const { stdout } = await run(argv, Number(cfg.exec_timeout_ms ?? 300_000));
      const id = threadStarted(stdout);
      if (!id) throw new Error("codex exec did not report a new thread");
      ctx.log(`opened thread ${id}${folder ? ` in ${folder}` : ""}`);
      ctx.setSession(id);
      // Codex Desktop runs queued messages only in threads it has loaded.
      const open = Array.isArray(cfg.open_command) ? (cfg.open_command as unknown[]).map(String) : ["open", "-g", "codex://threads/{session}"];
      if (open.length) await run(open.map((t) => t.replace("{session}", id)), 10_000).catch((e) => ctx.log(`could not open the thread in Codex: ${e.message}`));
      await send(text);
    },
    start() {
      lastScan = 0;
      timer = setInterval(poll, pollMs);
      timer.unref?.();
      poll();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
};
