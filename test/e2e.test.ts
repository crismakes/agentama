import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeConfig } from "../src/config.js";
import { parseRolloutLine, threadStarted } from "../src/drivers/codex-desktop.js";
import { silentOs } from "../src/os.js";
import { startHub, type RunningHub } from "../src/server.js";

const FIX = join(import.meta.dirname, "fixtures");
const THREAD = "019a2b3c-4d5e-6f70-8192-a3b4c5d6e7f8";
const port = 17000 + Math.floor(Math.random() * 2000);
const hubUrl = `http://127.0.0.1:${port}`;

let running: RunningHub;
let claude: Client;
let rollout: string;
let execLog: string;
let workDir: string;

async function text(res: any): Promise<string> {
  return res.content.map((c: any) => c.text).join("\n");
}

const wait = async () => text(await claude.callTool({ name: "wait", arguments: { timeout_seconds: 20 } }, undefined, { timeout: 30_000 }));

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentama-e2e-"));
  const day = join(dir, "codex", "sessions", "2026", "12", "05");
  mkdirSync(day, { recursive: true });
  rollout = join(day, `rollout-2026-12-05T10-00-00-${THREAD}.jsonl`);
  writeFileSync(rollout, JSON.stringify({ type: "session_meta", payload: { id: THREAD } }) + "\n");
  execLog = join(dir, "exec.log");
  workDir = join(dir, "work");
  mkdirSync(workDir);

  const exec = (...args: string[]) => ({ driver: "exec", command: ["node", join(FIX, "fake-agent.mjs"), ...args] });
  const cfg = normalizeConfig({
    data_dir: join(dir, "data"),
    agents: {
      claude: { driver: "pull", app: "claude-code" },
      dev: {
        driver: "codex-desktop",
        session: THREAD,
        codex_home: join(dir, "codex"),
        poll_ms: 50,
        queue_command: ["node", join(FIX, "fake-codex.mjs"), "{session}", "{prompt}", day, hubUrl],
        exec_command: ["node", join(FIX, "fake-codex-exec.mjs"), day, execLog],
        open_command: [],
      },
      r1: exec("reply"),
      r2: exec("silent"),
      lead2: exec("handoff", "r1"),
    },
  });
  running = await startHub(cfg, { port, os: silentOs, tickMs: 100 });
  claude = new Client({ name: "test-claude", version: "0" });
  await claude.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp?agent=claude`)));
});

afterAll(async () => {
  await claude?.close();
  await running?.close();
});

describe("end to end over HTTP + MCP", () => {
  it("exposes the tools and the agents with their conversations", async () => {
    const tools = (await claude.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["inbox", "reply", "send", "tasks", "wait", "whoami"]);
    const who = await text(await claude.callTool({ name: "whoami", arguments: {} }));
    expect(who).toContain('You are "claude"');
    expect(who).toContain(`dev [codex, ${THREAD}, idle]`);
    expect(who).toContain("call wait after sending");
  });

  it("an agent agentama delivers into is told not to wait, instead of blocking its turn", async () => {
    const dev = new Client({ name: "test-dev", version: "0" });
    await dev.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp?agent=dev`)));
    try {
      expect(await text(await dev.callTool({ name: "whoami", arguments: {} }))).toContain("instead of calling wait");
      const started = Date.now();
      expect(await text(await dev.callTool({ name: "wait", arguments: { timeout_seconds: 20 } }))).toContain("No need to wait");
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await dev.close();
    }
  });

  it("Claude Code → Codex Desktop (queue + rollout): the answer comes back through wait", async () => {
    // to= the thread id: goes on in that thread
    const sent = await text(await claude.callTool({ name: "send", arguments: { to: THREAD, text: "Implement the OCR window." } }));
    expect(sent).toMatch(/Task #\d+ → dev \(conversation 019a2b3c/);
    const got = await wait();
    expect(got).toContain("from dev (Codex, conversation " + THREAD);
    expect(got).toContain("Implemented on branch feat/ocr");
    // an explicit reply arrives before Codex's turn ends; then the hub sees the turn end in the rollout
    let state: any;
    for (let i = 0; i < 100; i++) {
      state = await (await fetch(`${hubUrl}/api/state`)).json();
      if (state.agents.find((a: any) => a.id === "dev").status === "idle") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(readFileSync(rollout, "utf8")).toContain("task_complete");
    expect(state.agents.find((a: any) => a.id === "dev").status).toBe("idle");
    expect(state.tasks[0]).toMatchObject({ from_agent: "claude", to_agent: "dev", status: "done", result_auto: false });
  }, 30_000);

  it("a new task opens a new Codex thread (codex exec) in the folder asked for, and the answer names it", async () => {
    const sent = await text(await claude.callTool({ name: "send", arguments: { to: "dev", text: "Write the README.", folder: workDir } }));
    expect(sent).toMatch(/Task #\d+ → dev \(in a new conversation\)/);
    const got = await wait();
    const args = JSON.parse(readFileSync(execLog, "utf8").trim().split("\n").at(-1)!);
    expect(args.slice(0, 4)).toEqual(["--json", "--skip-git-repo-check", "-C", workDir]);
    expect(args.at(-1)).toContain("You are **dev**");
    const state = await (await fetch(`${hubUrl}/api/state`)).json();
    const session = state.agents.find((a: any) => a.id === "dev").session;
    expect(session).not.toBe(THREAD);
    expect(got).toContain(`from dev (Codex, conversation ${session})`);
    expect(got).toContain(`in ${session}`);
    expect(state.tasks[0]).toMatchObject({ to_agent: "dev", to_session: session, folder: workDir });
  }, 30_000);

  it("to two agents, together: one message with both answers (one replied, one just finished)", async () => {
    await claude.callTool({ name: "send", arguments: { to: ["r1", "r2"], text: "Research independently.", together: true } });
    const got = await wait();
    expect(got).toContain("All 2 replies");
    expect(got).toMatch(/r1 did task \d+/);
    expect(got).toContain("r2 finished (silent)");
  }, 30_000);

  it("a task handed on stays open until the helper answers", async () => {
    await claude.callTool({ name: "send", arguments: { to: "lead2", text: "Do it with help." } });
    const got = await wait();
    expect(got).toContain("lead2 finished (handoff) (after the hand-off)");
    const { tasks } = await (await fetch(`${hubUrl}/api/tasks`)).json();
    const helper = tasks.find((t: any) => t.from_agent === "lead2");
    expect(helper).toMatchObject({ to_agent: "r1", status: "done" });
    expect(tasks.find((t: any) => t.id === helper.parent)).toMatchObject({ to_agent: "lead2", status: "done" });
  }, 30_000);

  it("rejects MCP calls without a known agent", async () => {
    const res = await fetch(`${hubUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(400);
  });
});

describe("rollout parsing", () => {
  it("finds task events wherever they sit in the record", () => {
    expect(parseRolloutLine(JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_trigger: "queue" } }))).toEqual({
      kind: "started",
      trigger: "queue",
    });
    expect(parseRolloutLine(JSON.stringify({ msg: { type: "task_complete", last_agent_message: "ok" } }))).toEqual({ kind: "complete", output: "ok" });
    expect(parseRolloutLine(JSON.stringify({ type: "response_item", payload: { type: "message" } }))).toBeNull();
    expect(parseRolloutLine("not json")).toBeNull();
  });

  it("reads the new thread's id from codex exec --json", () => {
    expect(threadStarted('{"type":"thread.started","thread_id":"01a2"}\n{"type":"turn.started"}\n')).toBe("01a2");
    expect(threadStarted("warning: x\n")).toBeUndefined();
  });
});
