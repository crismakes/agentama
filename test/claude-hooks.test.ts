import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeConfig } from "../src/config.js";
import { renderInstructions } from "../src/connect.js";
import type { DriverFactory } from "../src/drivers/types.js";
import { hasClaudeHooks, HOOK_SCRIPT, preToolUse, removeClaudeHooks, stop, writeClaudeHooks } from "../src/hooks.js";
import { Hub } from "../src/hub.js";
import { builtinDrivers } from "../src/drivers/index.js";
import type { OnboardPaths } from "../src/onboard.js";
import { silentOs } from "../src/os.js";
import { startHub, type RunningHub } from "../src/server.js";
import { Store } from "../src/store.js";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const flush = () => new Promise((r) => setImmediate(r));
const fakePush: DriverFactory = () => ({ capabilities: { pushes: true, detectsCompletion: true }, async send() {} });

// Claude Code sessions share the pull agent "claude"; codex does the work.
const team = { agents: { claude: { driver: "pull", app: "claude-code" }, codex: { driver: "fake", app: "codex", session: "thread-1" } } };

let hub: Hub | undefined;
let running: RunningHub | undefined;
afterEach(async () => {
  await hub?.stop();
  await running?.close();
  hub = running = undefined;
});

function setupHub() {
  hub = new Hub(normalizeConfig(team), new Store(":memory:"), { drivers: { ...builtinDrivers, fake: fakePush }, os: silentOs, hubUrl: "http://x" });
  return hub;
}

describe("answers go back to the Claude Code session that sent the task", () => {
  it("gives each session's hook only the answers to the tasks that session sent", async () => {
    const h = setupHub();
    const [ta] = h.send({ from: "claude", fromSession: "S-A", to: "codex", text: "Fix the login" });
    const [tb] = h.send({ from: "claude", fromSession: "S-B", to: "codex", text: "Review the docs" });
    const waitA = h.waitFor("claude", 5000, { scope: { session: "S-A", own: true }, replace: true });
    const waitB = h.waitFor("claude", 5000, { scope: { session: "S-B", own: true }, replace: true });
    h.reply("codex", tb.id, "docs look fine");
    await flush();
    expect((await waitB).text).toContain("docs look fine");
    h.reply("codex", ta.id, "login fixed on codex/login");
    await flush();
    const a = (await waitA).text!;
    expect(a).toContain("login fixed on codex/login");
    expect(a).not.toContain("docs look fine");
  });

  it("leaves tasks sent to claude by name, and answers from no known session, to a session that asks itself", async () => {
    const h = setupHub();
    const [old] = h.send({ from: "claude", to: "codex", text: "From before the hooks" });
    h.reply("codex", old.id, "old answer");
    const [byName] = h.send({ from: "codex", to: "claude", text: "Please review my branch" });
    await flush();
    expect(h.takeInbox("claude", Infinity, { session: "S-A", own: true }).text).toBe("");
    const asked = h.takeInbox("claude", Infinity, { session: "S-A" }).text;
    expect(asked).toContain("old answer");
    expect(asked).toContain("Please review my branch");
    // The task now belongs to that session: a hand-back by its id goes there.
    expect(h.store.task(byName.id)!.to_session).toBe("S-A");
  });

  it("delivers a task sent to a session's id into that session", async () => {
    const h = setupHub();
    h.send({ from: "claude", fromSession: "S-A", to: "codex", text: "Fix the login" });
    const waitA = h.waitFor("claude", 5000, { scope: { session: "S-A", own: true } });
    h.send({ from: "codex", to: "S-A", text: "Which branch should I use?" });
    await flush();
    expect((await waitA).text).toContain("Which branch should I use?");
  });

  it("sends a question to claude by name back to the session whose task it is working on", async () => {
    const h = setupHub();
    const [ta] = h.send({ from: "claude", fromSession: "S-A", to: "codex", text: "Fix the login" });
    h.send({ from: "claude", fromSession: "S-B", to: "codex", text: "Review the docs" });
    await flush();
    expect(h.store.task(ta.id)!.status).toBe("working");
    const waitA = h.waitFor("claude", 5000, { scope: { session: "S-A", own: true } });
    const [q] = h.send({ from: "codex", to: "claude", text: "Which branch should I use?" });
    await flush();
    expect(q.parent).toBe(ta.id);
    expect(q.to_session).toBe("S-A");
    expect((await waitA).text).toContain("Which branch should I use?");
    // Not part of any chain: it waits for a session to ask for it.
    const [free] = h.send({ from: "codex", to: "claude", parent: null, text: "Something new" });
    expect(free.to_session).toBeNull();
  });

  it("keeps one background wait per session: a newer one takes over", async () => {
    const h = setupHub();
    const first = h.waitFor("claude", 5000, { scope: { session: "S-A", own: true }, replace: true });
    const second = h.waitFor("claude", 5000, { scope: { session: "S-A", own: true }, replace: true });
    expect(await first).toEqual({ text: null, replaced: true });
    const [t] = h.send({ from: "claude", fromSession: "S-A", to: "codex", text: "Fix it" });
    h.reply("codex", t.id, "fixed");
    await flush();
    expect((await second).text).toContain("fixed");
  });

  it("matches agentama's tool calls to the session whose hook announced them, without changing the call", () => {
    let now = 1_000_000;
    hub = new Hub(normalizeConfig(team), new Store(":memory:"), { drivers: { ...builtinDrivers, fake: fakePush }, os: silentOs, hubUrl: "http://x", now: () => now });
    const h = hub;
    expect(preToolUse(h, "claude", { session_id: "S-A", cwd: "/repo", tool_name: "mcp__agentama__send", tool_input: { to: "codex", text: "x" } })).toBeNull();
    preToolUse(h, "claude", { session_id: "S-B", tool_name: "mcp__agentama__send", tool_input: { text: "y", to: "codex" } });
    preToolUse(h, "claude", { session_id: "S-C", tool_name: "Bash", tool_input: { to: "codex", text: "x" } }); // not agentama's
    expect(h.sessionOfCall("claude", "send", { text: "x", to: "codex", title: undefined })).toBe("S-A");
    expect(h.sessionOfCall("claude", "send", { to: "codex", text: "x" })).toBeUndefined(); // taken once
    expect(h.sessionOfCall("claude", "inbox", { to: "codex", text: "y" })).toBeUndefined(); // another tool
    now += 31_000; // the call never came
    expect(h.sessionOfCall("claude", "send", { to: "codex", text: "y" })).toBeUndefined();
  });

  it("blocks a stop with what is waiting for that session", async () => {
    const h = setupHub();
    expect(stop(h, "claude", { session_id: "S-A" })).toBeNull();
    const [t] = h.send({ from: "claude", fromSession: "S-A", to: "codex", text: "Fix it" });
    h.reply("codex", t.id, "fixed in abc");
    // Right after a stop the hook blocked, the background wait delivers instead (Claude Code limits blocks in a row).
    expect(stop(h, "claude", { session_id: "S-A", stop_hook_active: true })).toBeNull();
    expect(stop(h, "claude", { session_id: "S-B" })).toBeNull();
    const out = stop(h, "claude", { session_id: "S-A" }) as any;
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("fixed in abc");
  });

  it("records the folder the session works in, as its hook reported it", async () => {
    const h = setupHub();
    preToolUse(h, "claude", { session_id: "S-A", cwd: "/work/app", tool_name: "mcp__agentama__send", tool_input: {} });
    const [t] = h.send({ from: "claude", fromSession: "S-A", to: "codex", text: "Fix it" });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.store.task(t.id)!.from_folder).toBe("/work/app");
  });

  it("tells Claude Code that answers come back by themselves", () => {
    const cfg = normalizeConfig(team);
    expect(renderInstructions(cfg, "claude")).toContain("comes back to this session by itself");
    expect(renderInstructions(cfg, "claude")).not.toContain("after sending, call `wait`");
  });
});

describe("agentama's hooks in Claude Code's settings", () => {
  const files = () => {
    const d = tmp("agentama-hooks-");
    return { settings: join(d, ".claude", "settings.json"), script: join(d, ".agentama", "claude-code-hook.sh") };
  };

  it("are added next to the user's own settings and hooks, once, and removed without touching them", () => {
    const f = files();
    const mine = {
      model: "opus",
      hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "fmt" }] }] },
    };
    writeClaudeHooks(f.settings, f.script, "http://127.0.0.1:7420", "claude"); // creates the file
    writeFileSync(f.settings, JSON.stringify(mine, null, 2));
    expect(writeClaudeHooks(f.settings, f.script, "http://127.0.0.1:7420", "claude")).toBe(true);
    expect(writeClaudeHooks(f.settings, f.script, "http://127.0.0.1:7420", "claude")).toBe(false);
    const s = JSON.parse(readFileSync(f.settings, "utf8"));
    expect(s.model).toBe("opus");
    expect(s.hooks.PostToolUse).toEqual(mine.hooks.PostToolUse);
    expect(s.hooks.Stop[0]).toEqual(mine.hooks.Stop[0]);
    expect(s.hooks.Stop[1].hooks.map((h: any) => h.command.split(" ")[2])).toEqual(["stop", "wait"]);
    expect(s.hooks.Stop[1].hooks[1].asyncRewake).toBe(true);
    expect(s.hooks.PreToolUse[0].matcher).toBe("mcp__agentama__.*");
    expect(readFileSync(f.script, "utf8")).toBe(HOOK_SCRIPT);
    expect(hasClaudeHooks(f.settings, f.script, "http://127.0.0.1:7420", "claude")).toBe(true);
    expect(hasClaudeHooks(f.settings, f.script, "http://127.0.0.1:7421", "claude")).toBe(false);
    // A new port replaces agentama's hooks instead of adding a second set.
    writeClaudeHooks(f.settings, f.script, "http://127.0.0.1:7421", "claude");
    expect(JSON.parse(readFileSync(f.settings, "utf8")).hooks.Stop).toHaveLength(2);

    removeClaudeHooks(f.settings, f.script);
    expect(JSON.parse(readFileSync(f.settings, "utf8"))).toEqual(mine);
    expect(existsSync(f.script)).toBe(false);
  });

  it("leaves a settings file that is not valid JSON alone", () => {
    const f = files();
    writeClaudeHooks(f.settings, f.script, "http://x", "claude");
    writeFileSync(f.settings, "{ not json");
    expect(() => writeClaudeHooks(f.settings, f.script, "http://x", "claude")).toThrow(/not valid JSON/);
    removeClaudeHooks(f.settings, f.script);
    expect(readFileSync(f.settings, "utf8")).toBe("{ not json");
  });
});

/** Run one of the hook commands agentama wrote, as Claude Code would: the input on stdin. */
function runHook(command: string, input: object): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn("/bin/sh", ["-c", command]);
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
    p.stdin.end(JSON.stringify(input));
  });
}

describe("the hook script against agentama's service", () => {
  it("connects Claude Code with hooks, names the session in send, and wakes the idle session with its answer", async () => {
    const home = tmp("agentama-hookrun-");
    const paths: OnboardPaths = {
      claudeDir: join(home, ".claude"),
      claudeJson: join(home, ".claude.json"),
      codexHome: join(home, ".codex"),
      geminiConfig: join(home, ".gemini", "config"),
      agentamaDir: join(home, ".agentama"),
    };
    const configFile = join(home, "agentama.yaml");
    writeFileSync(configFile, "port: 7420\nagents:\n  codex:\n    driver: fake\n    app: codex\n    session: thread-1\n");
    const { loadConfig } = await import("../src/config.js");
    running = await startHub(loadConfig(configFile), {
      port: 0,
      os: silentOs,
      dbPath: ":memory:",
      drivers: { fake: fakePush },
      onboard: {
        paths,
        run: async (cmd, args) => {
          if (cmd === "claude" && args[1] === "add") writeFileSync(paths.claudeJson, JSON.stringify({ mcpServers: { agentama: { type: "http", url: args.at(-1) } } }));
          return "";
        },
        detect: () => ({ "claude-code": { installed: true }, codex: { installed: true }, antigravity: { installed: false } }),
      },
    });
    const connected = await (await fetch(`${running.url}/api/setup/onboard/claude-code`, { method: "POST" })).json();
    expect(connected.app).toMatchObject({ connected: true, hooks: true });
    const hooks = JSON.parse(readFileSync(join(paths.claudeDir, "settings.json"), "utf8")).hooks;
    const cmd = (ev: string) => [...hooks.PreToolUse, ...hooks.Stop].flatMap((g: any) => g.hooks).find((h: any) => h.command.includes(` ${ev} `)).command;

    // PreToolUse: announces the call and leaves it as it is (it prints nothing).
    const args = { to: "codex", text: "Fix the login" };
    const pre = await runHook(cmd("pre-tool"), { session_id: "S-A", cwd: home, tool_name: "mcp__agentama__send", tool_input: args });
    expect(pre).toMatchObject({ code: 0, stdout: "" });

    // The call itself, over MCP, as the model made it: agentama knows it comes from S-A.
    const client = new Client({ name: "claude-code", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${running.url}/mcp?agent=claude`)));
    const sent = (await client.callTool({ name: "send", arguments: args })) as any;
    expect(sent.content[0].text).toContain("comes back to this session by itself");
    await client.close();
    const task = running.hub.store.listTasks().find((t) => t.text === "Fix the login")!;
    expect(task.from_session).toBe("S-A");

    // Stop with nothing waiting: the turn ends.
    expect(await runHook(cmd("stop"), { session_id: "S-A" })).toMatchObject({ code: 0, stdout: "" });

    // The background wait: exits 2 with the answer once codex replies, which wakes the session.
    const waiting = runHook(cmd("wait"), { session_id: "S-A", cwd: home });
    await new Promise((r) => setTimeout(r, 300));
    running.hub.reply("codex", task.id, "login fixed on codex/login");
    const woke = await waiting;
    expect(woke.code).toBe(2);
    expect(woke.stderr).toContain("login fixed on codex/login");

    // A second wait of the session replaces the first: the first ends quietly.
    const w1 = runHook(cmd("wait"), { session_id: "S-A" });
    await new Promise((r) => setTimeout(r, 300));
    const w2 = runHook(cmd("wait"), { session_id: "S-A" });
    expect(await w1).toMatchObject({ code: 0, stderr: "" });

    // Disconnect takes the hooks out again; the last wait ends with them (agentama no longer knows the agent).
    await fetch(`${running.url}/api/setup/onboard/claude-code`, { method: "DELETE" });
    expect(existsSync(join(paths.agentamaDir, "claude-code-hook.sh"))).toBe(false);
    expect(JSON.parse(readFileSync(join(paths.claudeDir, "settings.json"), "utf8")).hooks).toBeUndefined();
    expect((await w2).code).toBe(0);
  }, 20_000);
});
