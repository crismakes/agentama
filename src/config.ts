import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { type Lang, parseLang } from "./lang.js";

export interface AgentConfig {
  /** Driver id: exec | codex-desktop | antigravity | manual | pull | human */
  driver: string;
  /** Which app the agent lives in (claude-code | codex | antigravity | other); used for setup help. */
  app?: string;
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
  /** The language agentama writes to agents in, and asks them to write tasks and replies in (`language:`, default en). */
  language: Lang;
  agents: Record<string, AgentConfig>;
  dataDir: string;
  /** Where versions before the rename kept the database (`<data dir>/hub.db`), when no data_dir is set: `.agent-hub`. */
  legacyDataDir?: string;
  configPath?: string;
}

/** A project's own config, found in the current folder or above. */
export const CONFIG_FILE = "agentama.yaml";
/** The config in agentama's home folder (~/.agentama). */
export const HOME_CONFIG_FILE = "config.yaml";
/** The database file, in the data folder. */
export const DATA_FILE = "data.db";
/** Names used before the rename (agent-hub); still read, and moved to the new names where agentama owns the folder. */
const LEGACY_CONFIG_FILE = "agent-hub.yaml";
const LEGACY_DATA_DIR = ".agent-hub";
const LEGACY_DATA_FILE = "hub.db";
export const HUMAN = "human";

export function findConfig(start = process.cwd()): string | undefined {
  let dir = resolve(start);
  for (;;) {
    for (const name of [CONFIG_FILE, LEGACY_CONFIG_FILE]) {
      const p = resolve(dir, name);
      if (existsSync(p)) return p;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function agentamaHome(): string {
  return process.env.AGENTAMA_HOME ?? join(homedir(), ".agentama");
}

/** Where agentama keeps its config when no project has an agentama.yaml: ~/.agentama/config.yaml. */
export function defaultConfigPath(): string {
  const p = join(agentamaHome(), HOME_CONFIG_FILE);
  const legacy = join(agentamaHome(), LEGACY_CONFIG_FILE);
  if (!existsSync(p) && existsSync(legacy)) renameSync(legacy, p);
  return p;
}

const STARTER = `# agentama: add and connect agents from the agentama app, or edit this file.
port: 7420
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
    delete (agents[id] as any).role; // roles were dropped: the task text says what to do
    if (agents[id].cwd) agents[id].cwd = resolve(base, String(agents[id].cwd));
  }
  if (!agents[HUMAN]) agents[HUMAN] = { driver: "human" };

  // Data: the data_dir set in the config; else agentama's home folder itself, or .agentama next to a project's config.
  const inHome = !!configPath && resolve(dirname(configPath)) === resolve(agentamaHome());
  const dataDir = resolve(base, String(raw.data_dir ?? (inHome ? "." : ".agentama")));
  const legacyDataDir = resolve(base, String(raw.data_dir ?? LEGACY_DATA_DIR));
  return {
    port: Number(raw.port ?? 7420),
    maxTaskDepth: Number(raw.max_task_depth ?? 6),
    staleAfterMinutes: Number(raw.stale_after_minutes ?? 30),
    pullNotifyAfterSeconds: Number(raw.pull_notify_after_seconds ?? 60),
    language: parseLang(raw.language),
    agents,
    dataDir,
    legacyDataDir,
    configPath,
  };
}

/**
 * The database file. A database left by a version before the rename (`<legacy data dir>/hub.db`, with its -wal and
 * -shm files) is moved to the new place first, so tasks and agent state carry over.
 */
export function dataFile(cfg: HubConfig): string {
  const file = join(cfg.dataDir, DATA_FILE);
  const legacy = cfg.legacyDataDir ? join(cfg.legacyDataDir, LEGACY_DATA_FILE) : undefined;
  if (legacy && !existsSync(file) && existsSync(legacy)) {
    mkdirSync(cfg.dataDir, { recursive: true });
    for (const ext of ["", "-wal", "-shm"]) if (existsSync(legacy + ext)) renameSync(legacy + ext, file + ext);
    try {
      if (!readdirSync(cfg.legacyDataDir!).length) rmdirSync(cfg.legacyDataDir!);
    } catch {
      /* keep the folder */
    }
  }
  return file;
}
