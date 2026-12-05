import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeConfig } from "../src/config.js";
import { parseRolloutLine } from "../src/drivers/codex-desktop.js";
import { silentOs } from "../src/os.js";
import { startHub, type RunningHub } from "../src/server.js";

const FIX = join(import.meta.dirname, "fixtures");
const THREAD = "019a2b3c-4d5e-6f70-8192-a3b4c5d6e7f8";
const port = 17000 + Math.floor(Math.random() * 2000);
const hubUrl = `http://127.0.0.1:${port}`;

let running: RunningHub;
let lead: Client;
let rollout: string;

async function text(res: any): Promise<string> {
  return res.content.map((c: any) => c.text).join("\n");
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-e2e-"));
  const day = join(dir, "codex", "sessions", "2026", "12", "05");
  mkdirSync(day, { recursive: true });
  rollout = join(day, `rollout-2026-12-05T10-00-00-${THREAD}.jsonl`);
  writeFileSync(rollout, JSON.stringify({ type: "session_meta", payload: { id: THREAD } }) + "\n");

  const cfg = normalizeConfig({
    lead: "lead",
    data_dir: join(dir, "data"),
    agents: {
      lead: { driver: "pull", role: "lead" },
      dev: {
        driver: "codex-desktop",
        session: THREAD,
        codex_home: join(dir, "codex"),
        poll_ms: 50,
        queue_command: ["node", join(FIX, "fake-codex.mjs"), "{session}", "{prompt}", rollout, hubUrl],
      },
      review: { driver: "exec", command: ["node", join(FIX, "fake-agent.mjs"), "conclude"] },
      r1: { driver: "exec", command: ["node", join(FIX, "fake-agent.mjs"), "submit"] },
      r2: { driver: "exec", command: ["node", join(FIX, "fake-agent.mjs"), "submit"] },
      quiet: { driver: "exec", command: ["node", join(FIX, "fake-agent.mjs"), "silent"], relay_output: "wake" },
    },
    groups: { researchers: ["r1", "r2"] },
  });
  running = await startHub(cfg, { port, os: silentOs, tickMs: 100 });
  lead = new Client({ name: "test-lead", version: "0" });
  await lead.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp?agent=lead`)));
});

afterAll(async () => {
  await lead?.close();
  await running?.close();
});

describe("end to end over HTTP + MCP", () => {
  it("exposes the tools and the team to an agent", async () => {
    const tools = (await lead.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["done", "inbox", "post", "read", "submit", "threads", "wait", "whoami"]);
    const who = await text(await lead.callTool({ name: "whoami", arguments: {} }));
    expect(who).toContain('You are "lead"');
    expect(who).toContain("You are the LEAD");
    expect(who).toContain("dev [codex-desktop");
  });

  it("lead → Codex Desktop (queue + rollout) → reviewer (exec) → CONCLUSION back to the lead", async () => {
    const posted = await text(
      await lead.callTool({ name: "post", arguments: { title: "OCR window", text: "Implement the OCR window.", mention: ["dev"] } }),
    );
    expect(posted).toContain("Woke: dev");

    const got = await text(await lead.callTool({ name: "wait", arguments: { timeout_seconds: 20 } }, undefined, { timeout: 30_000 }));
    expect(got).toContain("CONCLUSION: looks good");

    const rolloutText = readFileSync(rollout, "utf8");
    expect(rolloutText).toContain("task_complete");

    const thread = await (await fetch(`${hubUrl}/api/threads/t1`)).json();
    const authors = thread.messages.map((m: any) => m.author);
    expect(authors).toEqual(["lead", "dev", "review"]);
    // the hub saw Codex finish its turn, and recorded the reviewer's session when its process exited
    let state: any;
    for (let i = 0; i < 50; i++) {
      state = await (await fetch(`${hubUrl}/api/state`)).json();
      if (state.agents.find((a: any) => a.id === "review").session) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(state.agents.find((a: any) => a.id === "dev").status).toBe("idle");
    expect(state.agents.find((a: any) => a.id === "review").session).toBe("sess-review");
  }, 30_000);

  it("parallel round to a group: answers hidden, then delivered together", async () => {
    await lead.callTool({
      name: "post",
      arguments: { title: "Vision vs Tesseract", text: "Research independently.", mention: ["researchers"], mode: "parallel" },
    });
    const got = await text(await lead.callTool({ name: "wait", arguments: { timeout_seconds: 20 } }, undefined, { timeout: 30_000 }));
    expect(got).toContain("2/2 submitted");
    expect(got).toContain("r1's independent answer");
    expect(got).toContain("r2's independent answer");
  }, 30_000);

  it("relays a silent agent's final output", async () => {
    await lead.callTool({ name: "post", arguments: { title: "ping", text: "ping", mention: ["quiet"] } });
    const got = await text(await lead.callTool({ name: "wait", arguments: { timeout_seconds: 20 } }, undefined, { timeout: 30_000 }));
    expect(got).toContain("quiet finished (silent)");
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
});
