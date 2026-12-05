import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import YAML from "yaml";

export interface AgentConfig {
  /** Driver id: exec | codex-desktop | antigravity | manual | pull | human */
  driver: string;
  /** Free-text role, shown to other agents (e.g. "developer", "reviewer"). */
  role?: string;
  /** Native session / thread id in the agent's own harness, if the driver needs one. */
  session?: string;
  /** Working directory for drivers that spawn processes. */
  cwd?: string;
  /** exec driver: preset name (e.g. "claude-code") or explicit command. */
  preset?: string;
  command?: string[];
  /** Extra driver-specific options. */
  [key: string]: unknown;
}

export interface HubConfig {
  port: number;
  /** Agent id of the lead. Conclusions and round results are routed to it. */
  lead?: string;
  /** Agent-authored messages allowed in a thread before a human must step in. */
  maxAgentTurns: number;
  /** Minutes an agent may stay busy before the human is alerted. */
  staleAfterMinutes: number;
  /** Seconds a pull-driver agent may leave a wake-worthy message unread before the human is notified. */
  pullNotifyAfterSeconds: number;
  agents: Record<string, AgentConfig>;
  groups: Record<string, string[]>;
  dataDir: string;
  configPath?: string;
}

export const CONFIG_FILE = "agent-hub.yaml";
export const HUMAN = "human";

export function findConfig(start = process.cwd()): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const p = resolve(dir, CONFIG_FILE);
    if (existsSync(p)) return p;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function loadConfig(path?: string): HubConfig {
  const configPath = path ? resolve(path) : findConfig();
  const raw = configPath ? (YAML.parse(readFileSync(configPath, "utf8")) ?? {}) : {};
  return normalizeConfig(raw, configPath);
}

export function normalizeConfig(raw: any, configPath?: string): HubConfig {
  const base = configPath ? dirname(configPath) : process.cwd();
  const agents: Record<string, AgentConfig> = {};
  for (const [id, a] of Object.entries<any>(raw.agents ?? {})) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid agent id "${id}": use letters, digits, - or _`);
    if (id === "all") throw new Error(`"all" is reserved and cannot be an agent id`);
    agents[id] = { driver: "manual", ...(a ?? {}) };
    if (agents[id].cwd) agents[id].cwd = resolve(base, String(agents[id].cwd));
  }
  if (!agents[HUMAN]) agents[HUMAN] = { driver: "human", role: "the human owner; makes final decisions" };

  const groups: Record<string, string[]> = {};
  for (const [g, members] of Object.entries<any>(raw.groups ?? {})) {
    if (agents[g]) throw new Error(`Group "${g}" has the same name as an agent`);
    groups[g] = (members ?? []).map(String);
    for (const m of groups[g]) if (!agents[m]) throw new Error(`Group "${g}" lists unknown agent "${m}"`);
  }
  const lead = raw.lead ? String(raw.lead) : undefined;
  if (lead && !agents[lead]) throw new Error(`lead "${lead}" is not a configured agent`);

  return {
    port: Number(raw.port ?? 7420),
    lead,
    maxAgentTurns: Number(raw.max_agent_turns ?? 20),
    staleAfterMinutes: Number(raw.stale_after_minutes ?? 30),
    pullNotifyAfterSeconds: Number(raw.pull_notify_after_seconds ?? 60),
    agents,
    groups,
    dataDir: resolve(base, String(raw.data_dir ?? ".agent-hub")),
    configPath,
  };
}
