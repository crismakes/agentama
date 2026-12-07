import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";

export interface AgentConfig {
  /** Driver id: exec | codex-desktop | antigravity | manual | pull | human */
  driver: string;
  /** Which app the agent lives in (claude-code | codex | antigravity | other); used for setup help. */
  app?: string;
  /** Free-text role, shown to other agents (e.g. "developer", "reviewer"). */
  role?: string;
  /** Native session / thread id in the agent's own harness, if the driver needs one. */
  session?: string;
  /** Working directory for drivers that spawn processes; the default folder for new conversations. */
  cwd?: string;
  /** Each new task opens a new conversation (default: yes, where the driver can). false: all go to `session`. */
  new_conversations?: boolean;
  /** exec driver: preset name (e.g. "claude-code") or explicit command. */
  preset?: string;
  command?: string[];
  /** Extra driver-specific options. */
  [key: string]: unknown;
}

export interface HubConfig {
  port: number;
  /** How deep a chain of tasks may go (A asks B, B asks C, …) before the hub refuses: stops agents ping-ponging. */
  maxTaskDepth: number;
  /** Minutes an agent may stay busy before the human is alerted. */
  staleAfterMinutes: number;
  /** Seconds a pull-driver agent may leave a delivery waiting before the human is notified. */
  pullNotifyAfterSeconds: number;
  agents: Record<string, AgentConfig>;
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

/** Where the hub keeps its config when no project has an agent-hub.yaml. */
export function defaultConfigPath(): string {
  return join(process.env.AGENTAMA_HOME ?? join(homedir(), ".agentama"), CONFIG_FILE);
}

const STARTER = `# agentama: add and connect agents from the agentama app, or edit this file.
port: 7420
data_dir: ./data
agents: {}
`;

/** Create the default config if it does not exist. Returns its path. */
export function ensureDefaultConfig(): string {
  const p = defaultConfigPath();
  if (!existsSync(p)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, STARTER);
  }
  return p;
}

/** Edit the config file in place (comments and unknown keys are kept). */
export function editConfigFile(path: string, edit: (doc: YAML.Document) => void) {
  const doc = existsSync(path) ? YAML.parseDocument(readFileSync(path, "utf8")) : new YAML.Document({});
  if (doc.errors.length) throw new Error(`Cannot update ${path}: ${doc.errors[0].message}`);
  if (!YAML.isMap(doc.contents)) doc.contents = doc.createNode({}) as any;
  edit(doc);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, doc.toString());
}

export function loadConfig(path?: string): HubConfig {
  const fallback = defaultConfigPath();
  const configPath = path ? resolve(path) : (findConfig() ?? (existsSync(fallback) ? fallback : undefined));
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

  return {
    port: Number(raw.port ?? 7420),
    maxTaskDepth: Number(raw.max_task_depth ?? 6),
    staleAfterMinutes: Number(raw.stale_after_minutes ?? 30),
    pullNotifyAfterSeconds: Number(raw.pull_notify_after_seconds ?? 60),
    agents,
    dataDir: resolve(base, String(raw.data_dir ?? ".agent-hub")),
    configPath,
  };
}
