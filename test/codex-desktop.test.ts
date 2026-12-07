import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { parseRolloutLine, RolloutTracker, rolloutTurnOpen, runningCodexThreads, type RolloutEvent } from "../src/drivers/codex-desktop.js";

// Sanitized records from real Codex Desktop rollouts (codex-cli 0.173.0-alpha.4.1): turn events keep their
// real shape, other records are reduced to their type, ids and message text are replaced. It strings together
// four real segments (so timestamps are not monotonic): a queue-triggered turn, a turn the user interrupted,
// an instant abort handed off to a child turn, and a turn that completed with last_agent_message: null.
const FIXTURE = join(import.meta.dirname, "fixtures", "codex-rollout-desktop.jsonl");
const events = readFileSync(FIXTURE, "utf8")
  .trim()
  .split("\n")
  .map(parseRolloutLine)
  .filter((e): e is RolloutEvent => e !== null);

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

function recorder() {
  const calls: string[] = [];
  const sink = {
    turnStarted: () => calls.push("started"),
    turnCompleted: (r: { output?: string; error?: string } = {}) =>
      calls.push(r.error ? `failed: ${r.error}` : `completed: ${r.output ?? "(no output)"}`),
    stalled: (ms: number) => calls.push(`stalled ${ms}`),
  };
  return { calls, tracker: new RolloutTracker(sink, { abortGraceMs: 3000, pickupTimeoutMs: 20_000 }) };
}

describe("codex-desktop rollout parsing (real Codex Desktop records)", () => {
  it("finds every turn event with its real fields", () => {
    expect(events.map((e) => e.kind)).toEqual([
      "started", "complete", // queue-triggered turn
      "started", "aborted", // interrupted by the user
      "started", "aborted", "started", "complete", // abort handed off to a child turn
      "started", "complete", // last_agent_message: null
    ]);
    expect(events[0]).toEqual({ kind: "started", turnId: id(1), parentTurnId: undefined, trigger: "queue" });
    expect(events[1]).toEqual({ kind: "complete", turnId: id(1), output: "Final answer of turn 01." });
    expect(events[3]).toEqual({ kind: "aborted", turnId: id(2), reason: "interrupted" });
    expect(events[6]).toMatchObject({ kind: "started", turnId: id(4), parentTurnId: id(3), trigger: "composer" });
    expect(events[9]).toEqual({ kind: "complete", turnId: id(5), output: undefined });
  });
});

describe("RolloutTracker", () => {
  it("replays the real records into hub turn signals", () => {
    const { calls, tracker } = recorder();
    for (const e of events) tracker.event(e, 0);
    expect(calls).toEqual([
      "started",
      "completed: Final answer of turn 01.",
      "started",
      "failed: Codex turn interrupted", // settled by the next, unrelated turn
      "started",
      // abort + child turn: one logical turn, no signals
      "completed: Final answer of turn 04.",
      "started",
      "completed: (no output)",
    ]);
  });

  it("ends an interrupted turn after the grace period", () => {
    const { calls, tracker } = recorder();
    tracker.event({ kind: "started", turnId: "a" }, 0);
    tracker.event({ kind: "aborted", turnId: "a", reason: "interrupted" }, 1000);
    tracker.tick(3999);
    expect(calls).toEqual(["started"]);
    tracker.tick(4000);
    expect(calls).toEqual(["started", "failed: Codex turn interrupted"]);
  });

  it("treats a child turn started within the grace period as the same turn", () => {
    const { calls, tracker } = recorder();
    tracker.event({ kind: "started", turnId: "a" }, 0);
    tracker.event({ kind: "aborted", turnId: "a", reason: "interrupted" }, 0);
    tracker.tick(1500); // the child start lands in the next poll
    tracker.event({ kind: "started", turnId: "b", parentTurnId: "a" }, 1500);
    tracker.tick(10_000);
    tracker.event({ kind: "complete", turnId: "b", output: "done" }, 20_000);
    expect(calls).toEqual(["started", "completed: done"]);
  });

  it("reports a queued message that no turn picked up, once", () => {
    const { calls, tracker } = recorder();
    tracker.delivered(0);
    tracker.tick(19_999);
    expect(calls).toEqual([]);
    tracker.tick(20_000);
    tracker.tick(40_000);
    expect(calls).toEqual(["stalled 20000"]);
    tracker.event({ kind: "started", trigger: "queue" }, 60_000); // the human opened the thread
    expect(calls).toEqual(["stalled 20000", "started"]);
  });

  it("does not report a stall when the turn starts in time, or when queueing failed", () => {
    const { calls, tracker } = recorder();
    tracker.delivered(0);
    tracker.event({ kind: "started", trigger: "queue" }, 900);
    tracker.tick(60_000);
    tracker.delivered(100_000);
    tracker.undelivered();
    tracker.tick(200_000);
    expect(calls).toEqual(["started"]);
  });
});

describe("which Codex threads have a turn running", () => {
  const started = JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } });
  const complete = JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1", last_agent_message: "done" } });
  const other = JSON.stringify({ type: "response_item", payload: { type: "function_call" } });

  function codexHome(threads: { id: string; lines: string[]; updatedAgoMs: number }[], now: number) {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, updated_at_ms INTEGER, cwd TEXT)");
    for (const t of threads) {
      const file = join(home, `rollout-2026-12-07T00-00-00-${t.id}.jsonl`);
      writeFileSync(file, t.lines.join("\n") + "\n");
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run(t.id, file, now - t.updatedAgoMs, "/tmp");
    }
    db.close();
    return home;
  }

  it("reads the last turn event of each rollout", () => {
    const home = codexHome([{ id: "open", lines: [started, other], updatedAgoMs: 0 }], 0);
    expect(rolloutTurnOpen(join(home, "rollout-2026-12-07T00-00-00-open.jsonl"))).toBe(true);
    expect(rolloutTurnOpen(join(home, "missing.jsonl"))).toBe(false);
  });

  it("lists recently active threads whose turn has not ended, newest first", () => {
    const now = 10 * 60 * 60_000;
    const home = codexHome(
      [
        { id: "idle", lines: [started, complete], updatedAgoMs: 1_000 },
        { id: "busy-new", lines: [started, other], updatedAgoMs: 2_000 },
        { id: "busy-old", lines: [complete, started], updatedAgoMs: 60_000 },
        { id: "stale", lines: [started], updatedAgoMs: 5 * 60 * 60_000 },
      ],
      now,
    );
    expect(runningCodexThreads(home, now)).toEqual(["busy-new", "busy-old"]);
  });
});
