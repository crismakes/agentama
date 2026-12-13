import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentConfig } from "./config.js";
import { mergeMcpConfig } from "./connect.js";

/**
 * One-click setup of the apps agentama knows: give the app the agentama MCP tools and put agentama's instructions
 * where every conversation of that app reads them. Everything written here is agentama's own (a marked block, its
 * own plugin folder, its own MCP entry), so disconnecting removes exactly that and nothing of the user's.
 */

export const APPS = ["claude-code", "codex", "antigravity"] as const;
export type AppId = (typeof APPS)[number];

export const isApp = (s: string): s is AppId => (APPS as readonly string[]).includes(s);

export interface OnboardPaths {
  /** ~/.claude: CLAUDE.md there applies to every Claude Code session. */
  claudeDir: string;
  /** ~/.claude.json: user-scope MCP servers of Claude Code. */
  claudeJson: string;
  /** ~/.codex (CODEX_HOME): AGENTS.md there applies to every Codex conversation; config.toml has its MCP servers. */
  codexHome: string;
  /** ~/.gemini/config: Antigravity's global customizations (plugins/, mcp_config.json). */
  geminiConfig: string;
  /** agentama's own folder (~/.agentama): the hook script Claude Code runs lives there. */
  agentamaDir: string;
}

export function defaultPaths(home = homedir()): OnboardPaths {
  return {
    claudeDir: join(home, ".claude"),
    claudeJson: join(home, ".claude.json"),
    codexHome: process.env.CODEX_HOME || join(home, ".codex"),
    geminiConfig: join(home, ".gemini", "config"),
    agentamaDir: process.env.AGENTAMA_HOME ?? join(home, ".agentama"),
  };
}

/** ~/.claude/settings.json: Claude Code's user settings, where agentama's hooks go. */
export const claudeSettingsFile = (p: OnboardPaths) => join(p.claudeDir, "settings.json");

/** Runs a command line tool; resolves with stdout. */
export type Runner = (cmd: string, args: string[]) => Promise<string>;

export const runCommand: Runner = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 60_000 }, (err, out, stderr) =>
      err ? reject(new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${String(stderr || err.message).trim().slice(-300)}`)) : resolve(String(out)),
    ),
  );

// ───────────────────────── marked blocks in instruction files

export const BLOCK_START = "<!-- agentama:start (written by agentama; it updates or removes this block, edit outside it) -->";
export const BLOCK_END = "<!-- agentama:end -->";

function blockRange(text: string): [number, number] | undefined {
  const s = text.indexOf("<!-- agentama:start");
  if (s < 0) return undefined;
  const e = text.indexOf(BLOCK_END, s);
  return e < 0 ? undefined : [s, e + BLOCK_END.length];
}

/**
 * Add agentama's block to a Markdown file, or replace the one already there. Other content stays as it is.
 * Returns whether the file changed (an identical block is left alone).
 */
export function upsertBlock(file: string, body: string): boolean {
  const block = `${BLOCK_START}\n${body.trim()}\n${BLOCK_END}`;
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const r = blockRange(text);
  let out: string;
  if (r) out = text.slice(0, r[0]) + block + text.slice(r[1]);
  else out = text.trim() ? `${text.replace(/\s*$/, "")}\n\n${block}\n` : `${block}\n`;
  if (out === text) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out);
  return true;
}

/** Remove agentama's block from a file. Returns whether there was one. */
export function removeBlock(file: string): boolean {
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  const r = blockRange(text);
  if (!r) return false;
  const out = (text.slice(0, r[0]).replace(/\s*$/, "") + "\n" + text.slice(r[1]).replace(/^\s*/, "\n")).replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n");
  writeFileSync(file, out.trim() ? out.replace(/\s*$/, "\n") : "");
  return true;
}

export const hasBlock = (file: string) => existsSync(file) && !!blockRange(readFileSync(file, "utf8"));

// ───────────────────────── per app

/** Antigravity loads plugins from ~/.gemini/config/plugins/<name>/; a plugin's rules/AGENTS.md is always on. */
const antigravityPlugin = (p: OnboardPaths) => join(p.geminiConfig, "plugins", "agentama");

/** Where an app's agentama instructions go. */
export function instructionsFile(app: AppId, p: OnboardPaths): string {
  if (app === "claude-code") return join(p.claudeDir, "CLAUDE.md");
  if (app === "codex") return join(p.codexHome, "AGENTS.md");
  return join(antigravityPlugin(p), "rules", "AGENTS.md");
}

/** Write an app's agentama instructions. Returns whether anything changed. */
export function writeInstructions(app: AppId, text: string, p: OnboardPaths): boolean {
  if (app !== "antigravity") return upsertBlock(instructionsFile(app, p), text);
  const dir = antigravityPlugin(p);
  const rules = join(dir, "rules", "AGENTS.md");
  const body = text.trim() + "\n";
  if (existsSync(rules) && existsSync(join(dir, "plugin.json")) && readFileSync(rules, "utf8") === body) return false;
  mkdirSync(join(dir, "rules"), { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name: "agentama", description: "agentama: hand tasks to agents in other apps and get their answers back." }, null, 2) + "\n");
  writeFileSync(rules, body);
  return true;
}

export function removeInstructions(app: AppId, p: OnboardPaths) {
  if (app !== "antigravity") return void removeBlock(instructionsFile(app, p));
  rmSync(antigravityPlugin(p), { recursive: true, force: true });
}

export function hasInstructions(app: AppId, p: OnboardPaths): boolean {
  return app === "antigravity" ? existsSync(instructionsFile(app, p)) : hasBlock(instructionsFile(app, p));
}

const readJson = (file: string): any => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

const antigravityMcp = (p: OnboardPaths) => join(p.geminiConfig, "mcp_config.json");
const codexToml = (p: OnboardPaths) => join(p.codexHome, "config.toml");

/** The URL of the app's agentama MCP server for every conversation (Claude Code: user scope), if it has one. */
export function mcpUrl(app: AppId, p: OnboardPaths): string | undefined {
  if (app === "claude-code") return readJson(p.claudeJson)?.mcpServers?.agentama?.url;
  if (app === "antigravity") {
    const e = readJson(antigravityMcp(p))?.mcpServers?.agentama;
    return e?.url ?? e?.serverUrl;
  }
  if (!existsSync(codexToml(p))) return undefined;
  const lines = readFileSync(codexToml(p), "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "[mcp_servers.agentama]");
  if (start < 0) return undefined;
  for (let i = start + 1; i < lines.length && !lines[i].trim().startsWith("["); i++) {
    const m = lines[i].match(/^\s*url\s*=\s*"([^"]*)"/);
    if (m) return m[1];
  }
  return "";
}

export const hasMcp = (app: AppId, p: OnboardPaths) => mcpUrl(app, p) !== undefined;

/**
 * Give the app agentama's MCP tools for all its conversations (`url` names the agent). Left alone when it already has
 * them at that URL, so settings the user made on the entry (e.g. Codex approvals) stay.
 */
export async function installAppMcp(app: AppId, url: string, p: OnboardPaths, run: Runner): Promise<boolean> {
  const cur = mcpUrl(app, p);
  if (cur === url) return false;
  if (app === "claude-code") {
    if (cur !== undefined) await run("claude", ["mcp", "remove", "agentama", "-s", "user"]).catch(() => undefined);
    await run("claude", ["mcp", "add", "--scope", "user", "--transport", "http", "agentama", url]);
  } else if (app === "codex") {
    if (cur !== undefined) await run("codex", ["mcp", "remove", "agentama"]).catch(() => undefined);
    await run("codex", ["mcp", "add", "agentama", "--url", url]);
  } else {
    mergeMcpConfig(antigravityMcp(p), url);
  }
  return true;
}

export async function removeAppMcp(app: AppId, p: OnboardPaths, run: Runner) {
  if (app === "claude-code") await run("claude", ["mcp", "remove", "agentama", "-s", "user"]).catch(() => undefined);
  else if (app === "codex") await run("codex", ["mcp", "remove", "agentama"]).catch(() => undefined);
  else {
    const file = antigravityMcp(p);
    const cfg = readJson(file);
    if (cfg?.mcpServers?.agentama) {
      delete cfg.mcpServers.agentama;
      writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
    }
  }
}

/** How agentama talks to an app, and the name it gets unless the user has one already. */
export const APP_AGENT: Record<AppId, { name: string; config: AgentConfig }> = {
  "claude-code": { name: "claude", config: { driver: "pull", app: "claude-code" } },
  codex: { name: "codex", config: { driver: "codex-desktop", app: "codex" } },
  antigravity: { name: "antigravity", config: { driver: "antigravity", app: "antigravity" } },
};

/** What is left for the user after connecting, by app: apps only pick up new tools or files at certain moments. */
export const TODO: Record<AppId, string[]> = {
  "claude-code": ["new-session"],
  codex: ["restart-app", "approve-first-call"],
  antigravity: ["approve-first-call"],
};
