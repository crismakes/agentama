import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import YAML from "yaml";
import { loadConfig } from "../src/config.js";
import type { DriverFactory } from "../src/drivers/types.js";
import { silentOs } from "../src/os.js";
import { startHub, type RunningHub } from "../src/server.js";

// Stands in for codex-desktop: records what it is sent and ends the turn right away.
const sent: Record<string, string[]> = {};
const fakePush: DriverFactory = (ctx) => ({
  capabilities: { pushes: true, detectsCompletion: true },
  async send(text) {
    (sent[ctx.agentId] ??= []).push(text);
    setTimeout(() => ctx.turnCompleted({ output: "ok" }), 5);
  },
});

let dir: string;
let file: string;
let running: RunningHub;
let base: string;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}

const fileYaml = () => YAML.parse(readFileSync(file, "utf8"));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "agentama-team-"));
  file = join(dir, "agent-hub.yaml");
  writeFileSync(file, "# my team — keep this comment\nport: 7420\nagents:\n  solo:\n    driver: manual\n    role: helper # inline note\n");
  const cfg = loadConfig(file);
  running = await startHub(cfg, { port: 0, os: silentOs, dbPath: ":memory:", drivers: { "codex-desktop": fakePush }, tickMs: 50 });
  base = running.url;
});

afterAll(async () => {
  await running?.close();
});

describe("team setup over the API", () => {
  it("adds an agent while running and writes it to the config file, keeping comments", async () => {
    const r = await call("POST", "/api/agents", { id: "dev", driver: "codex-desktop", role: "开发", session: "thread-1" });
    expect(r.status).toBe(200);
    expect(r.body.agent).toMatchObject({ id: "dev", driver: "codex-desktop", app: "codex", role: "开发", status: "idle", pushes: true });
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# my team — keep this comment");
    expect(text).toContain("# inline note");
    expect(fileYaml().agents.dev).toEqual({ driver: "codex-desktop", role: "开发", session: "thread-1" });
    const state = (await call("GET", "/api/state")).body;
    expect(state.agents.map((a: any) => a.id)).toContain("dev");
    expect(state.configPath).toBe(file);
  });

  it("rejects bad input with a readable error", async () => {
    expect((await call("POST", "/api/agents", { id: "dev", driver: "manual" })).body.error).toMatch(/already exists/);
    expect((await call("POST", "/api/agents", { id: "has space", driver: "manual" })).body.error).toMatch(/Invalid name/);
    expect((await call("POST", "/api/agents", { id: "x", driver: "nope" })).body.error).toMatch(/Unknown driver/);
    expect((await call("POST", "/api/agents", { id: "x", driver: "codex-desktop" })).body.error).toMatch(/needs a session/);
    expect((await call("POST", "/api/agents", { id: "hub", driver: "manual" })).body.error).toMatch(/reserved/);
  });

  it("can hand the new agent a task at once, by name or by its conversation id", async () => {
    const posted = (await call("POST", "/api/tasks", { to: "thread-1", text: "hello" })).body;
    expect(posted.tasks[0]).toMatchObject({ from_agent: "human", to_agent: "dev", to_session: "thread-1" });
    await new Promise((r) => setTimeout(r, 100));
    expect(sent.dev?.[0]).toContain("hello");
    expect((await call("GET", `/api/tasks/${posted.tasks[0].id}`)).body.task.status).toBe("done");
  });

  it("edits an agent: settings change, the driver restarts, the file follows", async () => {
    const r = await call("PUT", "/api/agents/dev", { role: "reviewer", session: "thread-2" });
    expect(r.body.agent).toMatchObject({ role: "reviewer", session: "thread-2" });
    expect(fileYaml().agents.dev).toMatchObject({ role: "reviewer", session: "thread-2", driver: "codex-desktop" });
    expect((await call("PUT", "/api/agents/human", { role: "x" })).body.error).toMatch(/cannot be changed/);
  });

  it("turns off Codex's per-call confirmation only when asked, and only for Codex", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "agentama-codexhome-"));
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      expect((await call("POST", "/api/agents/dev/allow-tools")).body.error).toMatch(/do step 1 first/);
      writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.agentama]\nurl = "x"\n');
      expect((await call("POST", "/api/agents/dev/allow-tools")).body.done).toMatch(/without asking/);
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toContain('default_tools_approval_mode = "approve"');
      expect((await call("POST", "/api/agents/solo/allow-tools")).body.error).toMatch(/only Codex/);
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });

  it("gives connect steps per app, and sends instructions into a push agent", async () => {
    const g = (await call("GET", "/api/agents/dev/connect")).body;
    expect(g.mcp).toMatchObject({ kind: "command", command: `codex mcp add agentama --url "${base}/mcp?agent=dev"` });
    expect(g.instructions.text).toContain("You are **dev** (reviewer)");
    const solo = (await call("GET", "/api/agents/solo/connect")).body;
    expect(solo.instructions.how).toBe("paste");
    expect(solo.mcp.kind).toBe("generic");

    sent.dev = [];
    expect((await call("POST", "/api/agents/dev/send-instructions")).body.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.dev[0]).toContain("## agentama");
    expect((await call("POST", "/api/agents/solo/send-instructions")).body.error).toMatch(/paste the text/);
  });

  it("notices when an agent's harness connects over MCP", async () => {
    expect((await call("GET", "/api/state")).body.agents.find((a: any) => a.id === "dev").mcpSeenAt).toBeNull();
    await fetch(`${base}/mcp?agent=dev`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect((await call("GET", "/api/state")).body.agents.find((a: any) => a.id === "dev").mcpSeenAt).toEqual(expect.any(Number));
  });

  it("removes an agent from the file, and fails its open tasks", async () => {
    const [x] = (await call("POST", "/api/tasks", { to: "solo", text: "paste me" })).body.tasks;
    expect((await call("DELETE", "/api/agents/solo")).body.ok).toBe(true);
    expect(fileYaml().agents.solo).toBeUndefined();
    expect((await call("GET", `/api/tasks/${x.id}`)).body.task).toMatchObject({ status: "failed", result: "solo was removed from agentama." });
    expect((await call("DELETE", "/api/agents/human")).body.error).toMatch(/cannot be removed/);
  });
});

describe("config file written by the app", () => {
  it("stays readable block YAML when the file started with `agents: {}`", async () => {
    const d = mkdtempSync(join(tmpdir(), "agentama-starter-"));
    const f = join(d, "agent-hub.yaml");
    writeFileSync(f, "# starter\nport: 7420\nagents: {}\n");
    const hub = await startHub(loadConfig(f), { port: 0, os: silentOs, dbPath: ":memory:" });
    try {
      const res = await fetch(`${hub.url}/api/agents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "claude", driver: "pull", app: "claude-code", role: "负责人" }),
      });
      expect(res.status).toBe(200);
      expect(readFileSync(f, "utf8")).toBe("# starter\nport: 7420\nagents:\n  claude:\n    driver: pull\n    app: claude-code\n    role: 负责人\n");
    } finally {
      await hub.close();
    }
  });
});

describe("connect steps for Antigravity", () => {
  it("gives the mcp_config.json entry the desktop app reads, not an agy command", async () => {
    const { connectGuide } = await import("../src/connect.js");
    const cfg = { port: 7420, agents: { review: { driver: "antigravity", session: "c1", role: "审查" } } } as any;
    const g = connectGuide(cfg, "review", "http://127.0.0.1:7420");
    expect(g.mcp.kind).toBe("json");
    expect(g.mcp.file).toBe("~/.gemini/config/mcp_config.json");
    expect(JSON.parse(g.mcp.json!)).toEqual({ mcpServers: { agentama: { url: "http://127.0.0.1:7420/mcp?agent=review" } } });
    expect(g.instructions.how).toBe("send");
  });
});

describe("installing the MCP entry for Antigravity", () => {
  it("adds agentama to mcp_config.json and keeps the user's other servers", async () => {
    const { mergeMcpConfig, installMcp } = await import("../src/connect.js");
    const home = mkdtempSync(join(tmpdir(), "agentama-home-"));
    const file = join(home, ".gemini", "config", "mcp_config.json");
    // empty file, as Antigravity creates it
    const cfg = { port: 7420, agents: { review: { driver: "antigravity", session: "c1" } } } as any;
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(file, "");
    expect(await installMcp(cfg, "review", "http://127.0.0.1:7420", home)).toContain(file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: { agentama: { url: "http://127.0.0.1:7420/mcp?agent=review" } } });

    writeFileSync(file, JSON.stringify({ mcpServers: { sqlite: { command: "sqlite-mcp" }, agentama: { url: "old" } }, other: 1 }));
    mergeMcpConfig(file, "http://new/mcp?agent=review");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: { sqlite: { command: "sqlite-mcp" }, agentama: { url: "http://new/mcp?agent=review" } }, other: 1 });

    writeFileSync(file, "{ not json");
    expect(() => mergeMcpConfig(file, "x")).toThrow(/not valid JSON/);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("lets Codex use agentama's tools without asking, touching only the agentama table", async () => {
    const { allowCodexTools } = await import("../src/connect.js");
    const file = join(mkdtempSync(join(tmpdir(), "agentama-codex-")), "config.toml");
    expect(allowCodexTools(file)).toBe(false);
    const before = [
      'model = "x"',
      "",
      "[mcp_servers.agentama]",
      'url = "http://127.0.0.1:7420/mcp?agent=codex"',
      'default_tools_approval_mode = "prompt"',
      "",
      "[mcp_servers.agentama.tools.reply]",
      'approval_mode = "approve"',
      "",
      "[mcp_servers.other]",
      'url = "http://other"',
      "",
    ].join("\n");
    writeFileSync(file, before);
    expect(allowCodexTools(file)).toBe(true);
    expect(allowCodexTools(file)).toBe(true); // idempotent
    const after = readFileSync(file, "utf8");
    expect(after.match(/default_tools_approval_mode/g)).toHaveLength(1);
    expect(after).toBe(before.replace('[mcp_servers.agentama]\nurl', '[mcp_servers.agentama]\ndefault_tools_approval_mode = "approve"\nurl').replace('default_tools_approval_mode = "prompt"\n', ""));
  });

  it("leaves Claude Code's project-scoped command to the user", async () => {
    const { installMcp } = await import("../src/connect.js");
    const cfg = { port: 7420, agents: { claude: { driver: "pull", app: "claude-code" } } } as any;
    await expect(installMcp(cfg, "claude", "http://x")).rejects.toThrow(/yourself/);
  });
});
