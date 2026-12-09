import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentapiError,
  createAntigravityDriver,
  createRpc,
  discoverServer,
  pendingApproval,
  StatusTracker,
  turnResult,
  type AntigravityApi,
  type Snapshot,
  type Step,
} from "../src/drivers/antigravity.js";
import type { DriverContext, TurnResult } from "../src/drivers/types.js";

// Real GetCascadeTrajectorySteps results (Antigravity 2.38.0), reduced to type/status/response.
const STEPS: Record<string, Step[]> = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "antigravity-steps.json"), "utf8"));

const snap = (status: string, stepCount: number, reason = "NO_TOOL_CALL"): Snapshot => ({
  status: `CASCADE_RUN_STATUS_${status}`,
  stepCount,
  reason: `EXECUTOR_TERMINATION_REASON_${reason}`,
});

// Status sequences polled every 0.2-0.4 s from real Antigravity turns started with `agentapi send-message`.
const TRACES = {
  simple: [snap("IDLE", 2, "NO_TOOL_CALL"), snap("RUNNING", 2), snap("RUNNING", 3), snap("RUNNING", 4), snap("IDLE", 4)],
  canceled: [snap("IDLE", 4), snap("RUNNING", 4), snap("IDLE", 6, "USER_CANCELED")],
  // the reason field still says USER_CANCELED (previous turn) while the next turn runs
  toolTurn: [snap("IDLE", 6, "USER_CANCELED"), snap("RUNNING", 6, "USER_CANCELED"), snap("RUNNING", 7, "USER_CANCELED"), snap("RUNNING", 8, "USER_CANCELED"), snap("IDLE", 8)],
};

const run = (trace: Snapshot[]) => {
  const t = new StatusTracker();
  return trace.flatMap((s) => t.observe(s));
};

describe("StatusTracker (real Antigravity status sequences)", () => {
  it("reports start and end of a turn, and where the turn's steps begin", () => {
    expect(run(TRACES.simple)).toEqual([{ kind: "started" }, { kind: "ended", fromStep: 2, reason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL" }]);
    expect(run(TRACES.canceled)).toEqual([{ kind: "started" }, { kind: "ended", fromStep: 4, reason: "EXECUTOR_TERMINATION_REASON_USER_CANCELED" }]);
    expect(run(TRACES.toolTurn)).toEqual([{ kind: "started" }, { kind: "ended", fromStep: 6, reason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL" }]);
  });

  it("catches a turn that started and ended between two polls", () => {
    expect(run([snap("IDLE", 2), snap("IDLE", 4)])).toEqual([{ kind: "started" }, { kind: "ended", fromStep: 2, reason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL" }]);
  });

  it("says nothing while idle, and treats a conversation already running at start as a turn", () => {
    expect(run([snap("IDLE", 4), snap("IDLE", 4)])).toEqual([]);
    expect(run([snap("RUNNING", 77), snap("IDLE", 80)])).toEqual([{ kind: "started" }, { kind: "ended", fromStep: 76, reason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL" }]);
  });
});

describe("turnResult (real Antigravity steps)", () => {
  it("takes the last non-empty planner response as the output", () => {
    expect(turnResult(STEPS.simple_turn, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL")).toEqual({ output: "SENT-OK" });
    const r = turnResult(STEPS.tool_turn, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL");
    expect(r.error).toBeUndefined();
    expect(r.output).toMatch(/^I do not have a separate file-listing tool/);
  });

  it("marks a canceled turn as failed and keeps its partial output", () => {
    const r = turnResult(STEPS.canceled_turn, "EXECUTOR_TERMINATION_REASON_USER_CANCELED");
    expect(r.error).toBe("Antigravity turn canceled");
    expect(r.output).toMatch(/^Throughout human history, bridges/);
    // the step status alone is enough (e.g. when the summary has no reason)
    expect(turnResult(STEPS.canceled_turn).error).toBe("Antigravity turn canceled");
  });
});

describe("agentapi output", () => {
  it("accepts a real success and reports real errors", () => {
    expect(agentapiError(0, '{"response":{"sendMessage":{"recipientId":"x","content":"hi"}}}', "")).toBeUndefined();
    // error with exit code 0, as agentapi prints it
    expect(agentapiError(0, '{\n  "error": "ANTIGRAVITY_LS_ADDRESS is not set"\n}\n', "")).toBe("ANTIGRAVITY_LS_ADDRESS is not set");
    expect(agentapiError(1, '{"response":{},"error":"--as-user can only be used by a sidecar, such as a scheduled automation"}', "")).toMatch(/sidecar/);
    // agentapi sometimes echoes raw newlines inside JSON strings
    expect(agentapiError(0, '{"response":{"sendMessage":{"content":"line1\nline2"}}}', "")).toBeUndefined();
    expect(agentapiError(2, "", "boom")).toBe("boom");
    // new-conversation (real output, 2.38.0)
    const created = '{\n  "response": {\n    "newConversation": {\n      "prompt": "hi",\n      "conversationId": "56255430-ae98-4045-a598-e7a192cf38d5"\n    }\n  }\n}';
    expect(agentapiError(0, created, "", "newConversation")).toBeUndefined();
    expect(agentapiError(0, created, "")).toBeDefined(); // not a sendMessage success
  });
});

describe("discoverServer", () => {
  it("uses the discovery file of a live language server and skips stale ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-"));
    mkdirSync(join(dir, "daemon"));
    writeFileSync(join(dir, "daemon", "hub_111.json"), JSON.stringify({ pid: 999_999_999, httpPort: 111, csrfToken: "stale" }));
    writeFileSync(join(dir, "daemon", "hub_222.json"), JSON.stringify({ pid: process.pid, httpsPort: 221, httpPort: 222, lsVersion: "2.38.0", csrfToken: "live" }));
    expect(discoverServer(dir)).toEqual({ address: "127.0.0.1:222", token: "live", cli: false });
    expect(discoverServer(join(dir, "nope"))).toBeUndefined();
  });

  it("prefers the desktop app's server over the agy CLI's own (`agy --hub`), even when that one is newer", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-"));
    mkdirSync(join(dir, "daemon"));
    writeFileSync(join(dir, "daemon", "hub_301.json"), JSON.stringify({ pid: process.pid, httpPort: 301, csrfToken: "desktop" }));
    writeFileSync(join(dir, "daemon", "hub_302.json"), JSON.stringify({ pid: process.ppid, httpPort: 302, csrfToken: "cli" }));
    // Real command lines (Antigravity 2.38.0); the CLI's file is written last.
    const cmds: Record<number, string> = {
      [process.pid]: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity --subclient_type hub",
      [process.ppid]: "/Users/me/.gemini/bin/agy --hub --hub-port=302 --app_data_dir=antigravity",
    };
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, "daemon", "hub_302.json"), later, later);
    expect(discoverServer(dir, (pid) => cmds[pid] ?? "")).toEqual({ address: "127.0.0.1:301", token: "desktop", cli: false });
    expect(discoverServer(dir, () => "")).toEqual({ address: "127.0.0.1:302", token: "cli", cli: false });
  });

  it("does not stay on the agy CLI's server once the desktop app's is back", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-"));
    mkdirSync(join(dir, "daemon"));
    const cmds: Record<number, string> = {
      [process.pid]: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone",
      [process.ppid]: "/Users/me/.gemini/bin/agy --hub --hub-port=402 --app_data_dir=antigravity",
    };
    // The desktop app is closed: only `agy --hub` is there.
    writeFileSync(join(dir, "daemon", "hub_402.json"), JSON.stringify({ pid: process.ppid, httpPort: 402, csrfToken: "cli" }));
    const rpc = createRpc(dir, { commandOf: (pid) => cmds[pid] ?? "", cliRecheckMs: 0 });
    expect(rpc.server().address).toBe("127.0.0.1:402");
    // The desktop app starts again; the CLI's server still answers, so no request fails to trigger a refresh.
    writeFileSync(join(dir, "daemon", "hub_401.json"), JSON.stringify({ pid: process.pid, httpPort: 401, csrfToken: "desktop" }));
    expect(rpc.server().address).toBe("127.0.0.1:401");
    // The desktop app's server is kept without looking again.
    rmSync(join(dir, "daemon", "hub_401.json"));
    expect(rpc.server().address).toBe("127.0.0.1:401");
  });
});

describe("antigravity driver", () => {
  it("sends, then reports the turn and its final answer from the polled status", async () => {
    const snaps = [snap("IDLE", 2), snap("RUNNING", 3), snap("IDLE", 4)];
    const sent: string[] = [];
    const events: string[] = [];
    const api: AntigravityApi = {
      snapshot: async () => snaps.shift() ?? snap("IDLE", 4),
      steps: async (_id, offset) => (offset === 2 ? STEPS.simple_turn : []),
      send: async (id, text) => void sent.push(`${id}: ${text}`),
    };
    const ctx = {
      agentId: "review",
      config: { driver: "antigravity", session: "conv-1" },
      getSession: () => "conv-1",
      turnStarted: () => events.push("started"),
      turnCompleted: (r?: TurnResult) => events.push(`completed ${JSON.stringify(r)}`),
      log: () => {},
    } as unknown as DriverContext;
    const d = createAntigravityDriver(ctx, api);
    await d.poll(); // baseline: idle
    await d.send("[agent-hub] hello");
    await d.poll();
    await d.poll();
    expect(sent).toEqual(["conv-1: [agent-hub] hello"]);
    expect(events).toEqual(["started", 'completed {"output":"SENT-OK"}']);
  });
});

describe("antigravity driver, new conversation", () => {
  it("opens one with the instructions, the folder and the task, and follows that conversation's turn", async () => {
    let session = "conv-1";
    const opened: string[] = [];
    const events: string[] = [];
    const snaps: Record<string, Snapshot[]> = { "conv-1": [snap("IDLE", 9)], "conv-2": [snap("IDLE", 3)] };
    const api: AntigravityApi = {
      snapshot: async (id) => (snaps[id].length > 1 ? snaps[id].shift() : snaps[id][0]),
      steps: async (id, offset) => (id === "conv-2" && offset === 0 ? STEPS.simple_turn : []),
      send: async () => {},
      newConversation: async (text, title) => {
        opened.push(`${title} | ${text}`);
        return "conv-2";
      },
      folderOf: async (id) => (id === "conv-1" ? "/work/app" : undefined),
    };
    const ctx = {
      agentId: "review",
      config: { driver: "antigravity", session: "conv-1" },
      getSession: () => session,
      setSession: (s: string) => (session = s),
      turnStarted: () => events.push("started"),
      turnCompleted: (r?: TurnResult) => events.push(`completed ${JSON.stringify(r)}`),
      log: () => {},
    } as unknown as DriverContext;
    const d = createAntigravityDriver(ctx, api);
    await d.poll();
    expect(await d.folderOf("conv-1")).toBe("/work/app");
    // The turn ran to its end before the first look: still seen as one turn.
    await d.openConversation({ text: "[agentama] Task #4", intro: "## agentama", folder: "/work/app", title: "agentama #4 x" });
    await d.poll();
    expect(session).toBe("conv-2");
    expect(opened[0]).toMatch(/^agentama #4 x \| ## agentama\n\nWork in \/work\/app\. .*\n\n\[agentama\] Task #4$/s);
    expect(events).toEqual(["started", 'completed {"output":"SENT-OK"}']);
  });
});

// A real step (Antigravity 2.38.0) of a turn that called an MCP tool not yet allowed: the turn stays RUNNING.
const WAITING: Step = {
  type: "CORTEX_STEP_TYPE_GENERIC",
  status: "CORTEX_STEP_STATUS_WAITING",
  requestedInteraction: { permission: { resource: { action: "mcp", target: "agent-hub/whoami" }, triggerSource: { type: "TYPE_DEFAULT_FALLBACK" } } } as any,
};

describe("approval waits", () => {
  it("finds the step waiting for the user's approval", () => {
    expect(pendingApproval(STEPS.simple_turn)).toBeUndefined();
    expect(pendingApproval([{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE" }, WAITING])).toEqual({ index: 1, what: "mcp agent-hub/whoami" });
  });

  it("notifies the human once while the turn waits", async () => {
    const snaps = [snap("IDLE", 5), snap("RUNNING", 7), snap("RUNNING", 8), snap("RUNNING", 8), snap("RUNNING", 8)];
    const notes: string[] = [];
    const api: AntigravityApi = {
      snapshot: async () => snaps.shift() ?? snap("RUNNING", 8),
      steps: async (_id, offset) => (offset === 5 ? [{ status: "CORTEX_STEP_STATUS_DONE" }, { status: "CORTEX_STEP_STATUS_DONE" }, WAITING] : []),
      send: async () => {},
    };
    const ctx = {
      agentId: "review",
      config: { driver: "antigravity", session: "conv-1" },
      getSession: () => "conv-1",
      turnStarted: () => {},
      turnCompleted: () => {},
      notify: (title: string, body: string) => notes.push(`${title} | ${body}`),
      log: () => {},
    } as unknown as DriverContext;
    const d = createAntigravityDriver(ctx, api);
    for (let i = 0; i < 5; i++) await d.poll();
    expect(notes).toEqual(["agentama: review needs your approval | Antigravity is waiting for you to allow mcp agent-hub/whoami. Approve it in the conversation to let the turn go on."]);
  });
});
