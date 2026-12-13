import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { loadConfig } from "../src/config.js";
import type { DriverFactory } from "../src/drivers/types.js";
import { BLOCK_END, BLOCK_START, removeBlock, upsertBlock, type OnboardPaths } from "../src/onboard.js";
import { silentOs } from "../src/os.js";
import { startHub, type RunningHub } from "../src/server.js";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

describe("agentama's block in an instruction file", () => {
  it("is appended after the user's own text, replaced in place, and removed without touching the rest", () => {
    const f = join(tmp("agentama-block-"), "CLAUDE.md");
    writeFileSync(f, "# My rules\n\nBe brief.\n");
    upsertBlock(f, "first version");
    expect(readFileSync(f, "utf8")).toBe(`# My rules\n\nBe brief.\n\n${BLOCK_START}\nfirst version\n${BLOCK_END}\n`);
    writeFileSync(f, readFileSync(f, "utf8") + "\nMore of my rules.\n");
    upsertBlock(f, "second version");
    const text = readFileSync(f, "utf8");
    expect(text).toContain("second version");
    expect(text).not.toContain("first version");
    expect(text.indexOf("second version")).toBeLessThan(text.indexOf("More of my rules."));
    expect(removeBlock(f)).toBe(true);
    expect(readFileSync(f, "utf8")).toBe("# My rules\n\nBe brief.\n\nMore of my rules.\n");
    expect(removeBlock(f)).toBe(false);
  });

  it("creates the file when there is none", () => {
    const f = join(tmp("agentama-block-"), "sub", "AGENTS.md");
    upsertBlock(f, "hello");
    expect(readFileSync(f, "utf8")).toBe(`${BLOCK_START}\nhello\n${BLOCK_END}\n`);
  });
});

describe("one-click setup", () => {
  const fakePush: DriverFactory = () => ({ capabilities: { pushes: true, detectsCompletion: true }, async send() {} });
  let running: RunningHub | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  async function setup() {
    const home = tmp("agentama-onboard-");
    const paths: OnboardPaths = {
      claudeDir: join(home, ".claude"),
      claudeJson: join(home, ".claude.json"),
      codexHome: join(home, ".codex"),
      geminiConfig: join(home, ".gemini", "config"),
      agentamaDir: join(home, ".agentama"),
    };
    mkdirSync(paths.codexHome, { recursive: true });
    writeFileSync(join(paths.codexHome, "AGENTS.md"), "# Codex rules of the user\n");
    writeFileSync(join(paths.codexHome, "config.toml"), 'model = "x"\n');
    mkdirSync(paths.geminiConfig, { recursive: true });
    writeFileSync(join(paths.geminiConfig, "mcp_config.json"), JSON.stringify({ mcpServers: { other: { url: "http://o" } } }));
    // The CLIs, as far as agentama uses them: they write the same files the real ones do.
    const commands: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      commands.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "claude" && args[1] === "add") writeFileSync(paths.claudeJson, JSON.stringify({ mcpServers: { agentama: { type: "http", url: args.at(-1) } } }));
      if (cmd === "claude" && args[1] === "remove") writeFileSync(paths.claudeJson, JSON.stringify({ mcpServers: {} }));
      const toml = join(paths.codexHome, "config.toml");
      if (cmd === "codex" && args[1] === "add") writeFileSync(toml, readFileSync(toml, "utf8") + `\n[mcp_servers.agentama]\nurl = "${args.at(-1)}"\n`);
      if (cmd === "codex" && args[1] === "remove") writeFileSync(toml, readFileSync(toml, "utf8").replace(/\n\[mcp_servers\.agentama\][^[]*/, "\n"));
      return "";
    };
    const configFile = join(home, "agentama.yaml");
    writeFileSync(configFile, "# mine\nport: 7420\nagents: {}\n");
    running = await startHub(loadConfig(configFile), {
      port: 0,
      os: silentOs,
      dbPath: ":memory:",
      drivers: { "codex-desktop": fakePush, antigravity: fakePush },
      onboard: {
        paths,
        run,
        detect: () => ({ "claude-code": { installed: true }, codex: { installed: true }, antigravity: { installed: true, running: true } }),
        newestSession: async (app) => (app === "codex" ? "thread-1" : app === "antigravity" ? "conv-1" : undefined),
      },
    });
    const call = async (method: string, path: string) => {
      const res = await fetch(running!.url + path, { method });
      return { status: res.status, body: (await res.json()) as any };
    };
    return { home, paths, commands, configFile, call, url: running.url };
  }

  it("shows each app as not connected at first", async () => {
    const t = await setup();
    const { body } = await t.call("GET", "/api/setup/onboard");
    expect(body.apps.map((a: any) => [a.app, a.installed, a.connected, a.agent])).toEqual([
      ["claude-code", true, false, null],
      ["codex", true, false, null],
      ["antigravity", true, false, null],
    ]);
  });

  it("connects each app with one call: agent, MCP tools for every conversation, instructions where all read them", async () => {
    const t = await setup();
    for (const app of ["claude-code", "codex", "antigravity"]) {
      const { status, body } = await t.call("POST", `/api/setup/onboard/${app}`);
      expect(status).toBe(200);
      expect(body.app).toMatchObject({ app, connected: true, mcp: true, instructions: true });
    }
    expect(t.commands).toEqual([
      `claude mcp add --scope user --transport http agentama ${t.url}/mcp?agent=claude`,
      `codex mcp add agentama --url ${t.url}/mcp?agent=codex`,
    ]);
    const team = YAML.parse(readFileSync(t.configFile, "utf8")).agents;
    expect(team).toEqual({
      claude: { driver: "pull", app: "claude-code" },
      codex: { driver: "codex-desktop", app: "codex", session: "thread-1" },
      antigravity: { driver: "antigravity", app: "antigravity", session: "conv-1" },
    });
    expect(readFileSync(join(t.paths.claudeDir, "CLAUDE.md"), "utf8")).toContain("You are **claude**");
    const codexRules = readFileSync(join(t.paths.codexHome, "AGENTS.md"), "utf8");
    expect(codexRules.startsWith("# Codex rules of the user\n")).toBe(true);
    expect(codexRules).toContain("You are **codex**");
    const plugin = join(t.paths.geminiConfig, "plugins", "agentama");
    expect(JSON.parse(readFileSync(join(plugin, "plugin.json"), "utf8")).name).toBe("agentama");
    expect(readFileSync(join(plugin, "rules", "AGENTS.md"), "utf8")).toContain('arrive as "Message from System"');
    expect(JSON.parse(readFileSync(join(t.paths.geminiConfig, "mcp_config.json"), "utf8")).mcpServers).toEqual({
      other: { url: "http://o" },
      agentama: { url: `${t.url}/mcp?agent=antigravity` },
    });
  });

  it("switches the language: saved in the config, instruction blocks rewritten, the user's own text kept", async () => {
    const t = await setup();
    await t.call("POST", "/api/setup/onboard/codex");
    await t.call("POST", "/api/setup/onboard/antigravity");
    const put = async (language: string) => {
      const res = await fetch(t.url + "/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ language }) });
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await put("zh")).body).toEqual({ language: "zh", rewritten: ["codex", "antigravity"] });
    expect(YAML.parse(readFileSync(t.configFile, "utf8")).language).toBe("zh");
    expect(readFileSync(t.configFile, "utf8").startsWith("# mine\n")).toBe(true);
    const codexRules = readFileSync(join(t.paths.codexHome, "AGENTS.md"), "utf8");
    expect(codexRules.startsWith("# Codex rules of the user\n")).toBe(true);
    expect(codexRules).toContain("你是 **codex**");
    expect(codexRules).toContain("任务和回复都用中文写");
    expect(codexRules).not.toContain("You are **codex**");
    expect(readFileSync(join(t.paths.geminiConfig, "plugins", "agentama", "rules", "AGENTS.md"), "utf8")).toContain("Message from System");
    expect((await t.call("GET", "/api/state")).body.language).toBe("zh");
    // Claude Code was not connected: nothing written for it.
    expect(existsSync(join(t.paths.claudeDir, "CLAUDE.md"))).toBe(false);

    expect((await put("zh")).body.rewritten).toEqual([]);
    expect((await put("fr")).status).toBe(400);
    expect((await put("en")).body.rewritten).toEqual(["codex", "antigravity"]);
    expect(readFileSync(join(t.paths.codexHome, "AGENTS.md"), "utf8")).toContain("You are **codex**");
  });

  it("brings installed instruction blocks up to date when the service starts, and leaves current ones alone", async () => {
    const t = await setup();
    await t.call("POST", "/api/setup/onboard/codex");
    await t.call("POST", "/api/setup/onboard/antigravity");
    const codexFile = join(t.paths.codexHome, "AGENTS.md");
    const agyFile = join(t.paths.geminiConfig, "plugins", "agentama", "rules", "AGENTS.md");
    const current = readFileSync(codexFile, "utf8");
    upsertBlock(codexFile, "an older version of the instructions");
    writeFileSync(agyFile, "an older version\n");
    await running!.close();

    const start = async () => {
      const logs: string[] = [];
      running = await startHub(loadConfig(t.configFile), {
        port: 0,
        os: silentOs,
        dbPath: ":memory:",
        drivers: { "codex-desktop": fakePush, antigravity: fakePush },
        onboard: { paths: t.paths, run: async () => "" },
        refreshInstructions: true,
        log: (m) => logs.push(m),
      });
      return logs;
    };
    expect(await start()).toContain("updated the agentama instructions in: codex, antigravity");
    expect(readFileSync(codexFile, "utf8")).toBe(current);
    expect(readFileSync(agyFile, "utf8")).toContain("You are **antigravity**");
    // Claude Code was never connected: no block appears for it.
    expect(existsSync(join(t.paths.claudeDir, "CLAUDE.md"))).toBe(false);
    await running!.close();
    expect((await start()).filter((m) => m.includes("instructions"))).toEqual([]);
  });

  it("does nothing twice when connecting again, and keeps an agent the user named", async () => {
    const t = await setup();
    await t.call("POST", "/api/setup/onboard/codex");
    await t.call("POST", "/api/setup/onboard/codex");
    expect(t.commands.filter((c) => c.startsWith("codex mcp add"))).toHaveLength(1);
    const rules = readFileSync(join(t.paths.codexHome, "AGENTS.md"), "utf8");
    expect(rules.split("agentama:start").length - 1).toBe(1);
    expect(Object.keys(YAML.parse(readFileSync(t.configFile, "utf8")).agents)).toEqual(["codex"]);
  });

  it("disconnects an app: removes only what agentama wrote", async () => {
    const t = await setup();
    await t.call("POST", "/api/setup/onboard/codex");
    await t.call("POST", "/api/setup/onboard/antigravity");
    const { body } = await t.call("DELETE", "/api/setup/onboard/codex");
    expect(body.app).toMatchObject({ connected: false, agent: null, mcp: false, instructions: false });
    expect(t.commands.at(-1)).toBe("codex mcp remove agentama");
    expect(readFileSync(join(t.paths.codexHome, "AGENTS.md"), "utf8")).toBe("# Codex rules of the user\n");
    await t.call("DELETE", "/api/setup/onboard/antigravity");
    expect(existsSync(join(t.paths.geminiConfig, "plugins", "agentama"))).toBe(false);
    expect(JSON.parse(readFileSync(join(t.paths.geminiConfig, "mcp_config.json"), "utf8")).mcpServers).toEqual({ other: { url: "http://o" } });
    expect(YAML.parse(readFileSync(t.configFile, "utf8")).agents).toEqual({});
  });

  it("refuses apps it cannot set up", async () => {
    const t = await setup();
    expect((await t.call("POST", "/api/setup/onboard/gemini-cli")).status).toBe(404);
  });
});
