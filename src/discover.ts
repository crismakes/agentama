import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { discoverServer, listConversations, type ConversationInfo } from "./drivers/antigravity.js";

/** What the setup wizard can offer on this machine. Best effort: every probe is local and read-only. */

function onPath(cmd: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, cmd);
    if (existsSync(p)) return p;
  }
  return undefined;
}

export interface AppStatus {
  installed: boolean;
  /** The desktop app is running (only where the hub can tell). */
  running?: boolean;
  cli?: string;
}

export interface DetectedApps {
  "claude-code": AppStatus;
  codex: AppStatus;
  antigravity: AppStatus;
}

export function codexHome() {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

export function antigravityHome() {
  return join(homedir(), ".gemini", "antigravity");
}

export function detectApps(): DetectedApps {
  const claude = onPath("claude");
  const codex = onPath("codex");
  return {
    "claude-code": { installed: !!claude || existsSync(join(homedir(), ".claude")), cli: claude },
    codex: { installed: !!codex || existsSync(codexHome()), cli: codex },
    antigravity: {
      installed: existsSync("/Applications/Antigravity.app") || existsSync(antigravityHome()),
      running: !!discoverServer(antigravityHome()),
    },
  };
}

/** The newest Codex state database in a Codex home, if any. */
function codexStateDb(home: string): string | undefined {
  try {
    const name = readdirSync(home, { withFileTypes: true })
      .filter((e) => e.isFile() && /^state_\d+\.sqlite$/.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]))[0];
    return name ? join(home, name) : undefined;
  } catch {
    return undefined;
  }
}

/** A Codex thread's folder and model settings, from Codex's state database. Best effort. */
export function codexThreadInfo(home: string, id: string): { cwd?: string; model?: string; effort?: string } {
  const db = codexStateDb(home);
  if (!db) return {};
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      const cols = new Set((conn.prepare("PRAGMA table_info(threads)").all() as any[]).map((c) => c.name));
      const pick = (c: string) => (cols.has(c) ? c : "NULL");
      const r = conn.prepare(`SELECT ${pick("cwd")} AS cwd, ${pick("model")} AS model, ${pick("reasoning_effort")} AS effort FROM threads WHERE id = ?`).get(id) as any;
      return r ? { cwd: r.cwd || undefined, model: r.model || undefined, effort: r.effort || undefined } : {};
    } finally {
      conn.close();
    }
  } catch {
    return {};
  }
}

/** Whether Codex's state database has this thread; undefined when there is no database to ask. */
export function codexThreadKnown(home: string, id: string): boolean | undefined {
  const db = codexStateDb(home);
  if (!db) return undefined;
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      return !!conn.prepare("SELECT 1 FROM threads WHERE id = ?").get(id);
    } finally {
      conn.close();
    }
  } catch {
    return undefined;
  }
}

/** Codex threads active since `sinceMs`, most recent first, with their rollout files. Best effort. */
export function recentCodexThreads(home: string, sinceMs: number, limit = 10): { id: string; rollout: string | null }[] {
  const db = codexStateDb(home);
  if (!db) return [];
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      const cols = new Set((conn.prepare("PRAGMA table_info(threads)").all() as any[]).map((c) => c.name));
      if (!cols.has("updated_at_ms")) return [];
      const rows = conn
        .prepare(`SELECT id, ${cols.has("rollout_path") ? "rollout_path" : "NULL"} AS rollout FROM threads WHERE updated_at_ms >= ? ORDER BY updated_at_ms DESC LIMIT ?`)
        .all(sinceMs, limit) as any[];
      return rows.map((r) => ({ id: String(r.id), rollout: r.rollout ? String(r.rollout) : null }));
    } finally {
      conn.close();
    }
  } catch {
    return [];
  }
}

export interface CodexThread {
  id: string;
  title: string;
  cwd: string | null;
  updatedAt: number | null;
  desktop: boolean;
}

/** Codex threads, newest first. Reads Codex's state database, falling back to its session index. */
export function listCodexThreads(home = codexHome(), limit = 60): CodexThread[] {
  const db = codexStateDb(home);
  if (db) {
    try {
      const conn = new DatabaseSync(db, { readOnly: true });
      try {
        const cols = new Set((conn.prepare("PRAGMA table_info(threads)").all() as any[]).map((c) => c.name));
        const has = (c: string) => cols.has(c);
        const title = ["name", "title", "first_user_message"].filter(has).map((c) => `NULLIF(${c}, '')`);
        const where = [has("archived") ? "archived = 0" : "", has("agent_path") ? "agent_path IS NULL" : "", has("attached_thread_parent_id") ? "attached_thread_parent_id IS NULL" : ""].filter(Boolean);
        const rows = conn
          .prepare(
            `SELECT id, ${title.length ? `COALESCE(${title.join(", ")}, id)` : "id"} AS title, ${has("cwd") ? "cwd" : "NULL"} AS cwd,
              ${has("updated_at_ms") ? "updated_at_ms" : has("updated_at") ? "updated_at * 1000" : "NULL"} AS updated, ${has("originator") ? "originator" : "NULL"} AS originator
             FROM threads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated DESC LIMIT ?`,
          )
          .all(limit) as any[];
        return rows.map((r) => ({
          id: String(r.id),
          title: String(r.title).replace(/\s+/g, " ").slice(0, 120),
          cwd: r.cwd ?? null,
          updatedAt: r.updated == null ? null : Number(r.updated),
          desktop: r.originator == null || /desktop/i.test(String(r.originator)),
        }));
      } finally {
        conn.close();
      }
    } catch {
      /* fall through to the index */
    }
  }
  const index = join(home, "session_index.jsonl");
  if (!existsSync(index)) return [];
  const byId = new Map<string, CodexThread>();
  for (const line of readFileSync(index, "utf8").split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r?.id) byId.set(r.id, { id: r.id, title: String(r.thread_name ?? r.id), cwd: null, updatedAt: Date.parse(r.updated_at) || null, desktop: true });
    } catch {
      /* skip */
    }
  }
  return [...byId.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, limit);
}

export async function listAntigravityConversations(home = antigravityHome()): Promise<ConversationInfo[]> {
  return listConversations(home);
}
