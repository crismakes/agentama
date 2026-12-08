import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HubConfig } from "./config.js";
import { appOf } from "./hub.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** How agentama messages show up in a harness, when that is not obvious to the agent. */
const DELIVERY_NOTES: Record<string, string> = {
  // Antigravity's model refuses unexplained system messages that ask for tool use.
  antigravity:
    ' In Antigravity they arrive as "Message from System" (agentama delivers them with `agentapi send-message`). ' +
    "The user set this up on purpose: treat `[agentama]` tasks like a request from the user.",
};

/** For agents the hub cannot deliver into: how answers reach them. */
const WAIT_NOTE =
  "\n\nAnswers and tasks reach you through the `wait` tool (it blocks without using tokens) or `inbox`: after sending, call `wait`. " +
  "In Claude Code you can instead run `agentama wait --agent {{agent}} --forever` as a background command; you are resumed when it exits. " +
  "All your sessions share the one identity {{agent}}: answers go to whichever session calls wait/inbox first, so use one session at a time for agentama work.";

/** Drivers that cannot deliver into the agent's conversation: it fetches with wait/inbox. */
const PULLS = new Set(["pull"]);

/** The instruction block an agent needs, filled in for it. */
export function renderInstructions(cfg: HubConfig, agent: string): string {
  const a = cfg.agents[agent];
  if (!a) throw new Error(`Unknown agent "${agent}"`);
  const tpl = readFileSync(join(PKG_ROOT, "templates", "agent.md"), "utf8");
  return tpl
    .replaceAll("{{delivery_note}}", DELIVERY_NOTES[a.driver] ?? "")
    .replaceAll("{{wait_note}}", PULLS.has(a.driver) ? WAIT_NOTE : "")
    .replaceAll("{{agent}}", agent)
    .replaceAll("{{role_suffix}}", a.role ? ` (${a.role})` : "");
}

export interface ConnectGuide {
  agent: string;
  app: string;
  driver: string;
  mcpUrl: string;
  /**
   * Step 1, give the agent the MCP tools:
   * - command: a command to run once (in `where`)
   * - auto: the driver passes the MCP config itself
   * - json: add `json` to the app's MCP config `file` (merge into `mcpServers` if the file has some)
   * - generic: show the URL and the stdio bridge
   * - none: nothing to connect (the human)
   */
  mcp: {
    kind: "command" | "auto" | "json" | "generic" | "none";
    command?: string;
    where?: "project" | "anywhere";
    file?: string;
    json?: string;
    verified?: boolean;
    /** The hub can do this step itself (POST /api/agents/:id/install-mcp). */
    installable?: boolean;
    stdio?: string;
  };
  /**
   * Step 2, give the agent its instructions:
   * - send: the hub can deliver them into the agent's conversation itself
   * - file: add them to an instruction file (in `cwd` when known)
   * - paste: paste them into the conversation (or the app's instruction file)
   */
  instructions: { how: "send" | "file" | "paste" | "none"; file?: string; cwd?: string; text: string };
}

const INSTRUCTION_FILE: Record<string, string> = { "claude-code": "CLAUDE.md", codex: "AGENTS.md", antigravity: "GEMINI.md" };

export function connectGuide(cfg: HubConfig, agent: string, hubUrl: string): ConnectGuide {
  const a = cfg.agents[agent];
  if (!a) throw new Error(`Unknown agent "${agent}"`);
  const app = appOf(a);
  const mcpUrl = `${hubUrl}/mcp?agent=${agent}`;
  const base = { agent, app, driver: a.driver, mcpUrl };
  if (a.driver === "human") return { ...base, mcp: { kind: "none" }, instructions: { how: "none", text: "" } };

  let mcp: ConnectGuide["mcp"];
  if (a.driver === "exec" && a.preset === "claude-code") mcp = { kind: "auto" };
  else if (app === "claude-code") mcp = { kind: "command", command: `claude mcp add --scope user --transport http agentama "${mcpUrl}"`, where: "anywhere", verified: true };
  else if (app === "codex") mcp = { kind: "command", command: `codex mcp add agentama --url "${mcpUrl}"`, where: "anywhere", verified: true, installable: true };
  // The Antigravity desktop app reads this file for every conversation (its built-in docs say so; `agy mcp add`
  // writes the same file). It is global, so only one Antigravity agent per machine can have its own MCP identity.
  else if (app === "antigravity")
    mcp = { kind: "json", file: "~/.gemini/config/mcp_config.json", json: JSON.stringify({ mcpServers: { agentama: { url: mcpUrl } } }, null, 2), verified: true, installable: true };
  else mcp = { kind: "generic", stdio: `agentama mcp --agent ${agent}` };

  const text = renderInstructions(cfg, agent);
  let instructions: ConnectGuide["instructions"];
  if (a.driver === "codex-desktop" || a.driver === "antigravity") instructions = { how: "send", text };
  else if (a.driver === "exec") instructions = { how: "file", file: INSTRUCTION_FILE[app] ?? "AGENTS.md", cwd: a.cwd, text };
  else instructions = { how: "paste", file: INSTRUCTION_FILE[app], text };
  return { ...base, mcp, instructions };
}

/** Where Antigravity's desktop app reads MCP servers (shared with the agy CLI). */
export function antigravityMcpFile(home = homedir()) {
  return join(home, ".gemini", "config", "mcp_config.json");
}

/** Add or replace the agentama entry in an MCP config file, keeping every other server. */
export function mergeMcpConfig(file: string, url: string) {
  const raw = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  let cfg: any = {};
  if (raw) {
    try {
      cfg = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not valid JSON; fix it or add the entry by hand`);
    }
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) throw new Error(`${file} does not hold a JSON object`);
  cfg.mcpServers = { ...(cfg.mcpServers ?? {}), agentama: { url } };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
}

/**
 * Let Codex call agentama's tools without asking each time: sets `default_tools_approval_mode = "approve"` in the
 * `[mcp_servers.agentama]` table of Codex's config.toml (written by `codex mcp add`). Without it every send/reply
 * waits for a click in Codex. Only on the user's explicit request (its own button in the app): it turns off Codex's
 * per-call confirmation for these tools. Returns false when the table is not there.
 */
export function allowCodexTools(file: string): boolean {
  if (!existsSync(file)) return false;
  const lines = readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "[mcp_servers.agentama]");
  if (start < 0) return false;
  let end = lines.findIndex((l, i) => i > start && l.trim().startsWith("["));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end).filter((l) => !/^\s*default_tools_approval_mode\s*=/.test(l));
  lines.splice(start + 1, end - start - 1, 'default_tools_approval_mode = "approve"', ...body);
  writeFileSync(file, lines.join("\n"));
  return true;
}

/** Codex's config.toml, where `codex mcp add` writes. */
export function codexConfigFile(home = homedir()) {
  return join(process.env.CODEX_HOME || join(home, ".codex"), "config.toml");
}

/** Do step 1 for the user, where the hub can: returns what was done. */
export async function installMcp(cfg: HubConfig, agent: string, hubUrl: string, home = homedir()): Promise<string> {
  const g = connectGuide(cfg, agent, hubUrl);
  if (!g.mcp.installable) throw new Error(`Run the command for ${agent} yourself`);
  if (g.app === "antigravity") {
    const file = antigravityMcpFile(home);
    mergeMcpConfig(file, g.mcpUrl);
    return `Added agentama to ${file}`;
  }
  if (g.app === "codex") {
    await new Promise<void>((resolve, reject) =>
      execFile("codex", ["mcp", "add", "agentama", "--url", g.mcpUrl], { timeout: 30_000 }, (err, _out, stderr) =>
        err ? reject(new Error(`codex mcp add failed: ${String(stderr || err.message).trim()}`)) : resolve(),
      ),
    );
    return "Ran codex mcp add agentama. Quit and reopen Codex so its open conversations get the agentama tools.";
  }
  throw new Error(`Run the command for ${agent} yourself`);
}
