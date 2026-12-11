import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * queued: not delivered yet · working: delivered to the assignee · done: answered ·
 * failed: could not be delivered, or the assignee's turn failed · canceled: by the human
 */
export type TaskStatus = "queued" | "working" | "done" | "failed" | "canceled";

export const FINISHED: readonly TaskStatus[] = ["done", "failed", "canceled"];

export interface Task {
  id: number;
  /** The task the sender was working on when it sent this one (a subtask). */
  parent: number | null;
  /** Tasks sent together: their replies go back in one message, once all are finished. */
  batch: string | null;
  from_agent: string;
  /** The sender's conversation when it sent the task. */
  from_session: string | null;
  to_agent: string;
  /** The assignee's conversation: where the task goes, or went. Null until delivered when it opens a new one. */
  to_session: string | null;
  /** The folder the sender asked for, when the task opens a new conversation. */
  folder: string | null;
  /** The folder the sender's conversation works in, when known. */
  from_folder: string | null;
  /** The folder the assignee's conversation works in, when known (filled in on delivery). */
  to_folder: string | null;
  /** A few words naming the matter: the sender's, else taken from the text. Names the new conversation. */
  title: string;
  text: string;
  status: TaskStatus;
  result: string | null;
  /** The result is the assignee's final output, relayed because it did not call reply. */
  result_auto: boolean;
  /** The result has been delivered to the sender. */
  result_seen: boolean;
  created_at: number;
  delivered_at: number | null;
  finished_at: number | null;
  /** Put away by the human: hidden from the board, kept for agents' tasks(id) and history. */
  archived_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, parent INTEGER, batch TEXT,
  from_agent TEXT NOT NULL, from_session TEXT, to_agent TEXT NOT NULL, to_session TEXT,
  text TEXT NOT NULL, status TEXT NOT NULL, result TEXT, result_auto INTEGER NOT NULL DEFAULT 0,
  result_seen INTEGER NOT NULL DEFAULT 0, folder TEXT,
  created_at INTEGER NOT NULL, delivered_at INTEGER, finished_at INTEGER, archived_at INTEGER,
  from_folder TEXT, to_folder TEXT, title TEXT);
CREATE INDEX IF NOT EXISTS tasks_to ON tasks(to_agent, status);
CREATE INDEX IF NOT EXISTS tasks_from ON tasks(from_agent, result_seen);
CREATE TABLE IF NOT EXISTS agent_state(agent_id TEXT PRIMARY KEY, session TEXT, mcp_seen_at INTEGER);
`;

function toTask(r: any): Task {
  const n = (v: any) => (v == null ? null : Number(v));
  return {
    id: Number(r.id),
    parent: n(r.parent),
    batch: r.batch ?? null,
    from_agent: r.from_agent,
    from_session: r.from_session ?? null,
    to_agent: r.to_agent,
    to_session: r.to_session ?? null,
    folder: r.folder ?? null,
    from_folder: r.from_folder ?? null,
    to_folder: r.to_folder ?? null,
    title: r.title || titleFrom(r.text),
    text: r.text,
    status: r.status,
    result: r.result ?? null,
    result_auto: !!r.result_auto,
    result_seen: !!r.result_seen,
    created_at: Number(r.created_at),
    delivered_at: n(r.delivered_at),
    finished_at: n(r.finished_at),
    archived_at: n(r.archived_at),
  };
}

export type NewTask = Pick<Task, "parent" | "batch" | "from_agent" | "from_session" | "to_agent" | "to_session" | "text" | "created_at"> &
  Partial<Pick<Task, "folder">> & { title?: string | null };

/** A conversation's name for a task: the title the sender gave, else the text's first sentence. One line, at most 40 characters. */
export function titleFrom(text: string, given?: string | null): string {
  const g = (given ?? "").replace(/\s+/g, " ").trim();
  let t = g;
  if (!t) {
    const line = text.split("\n").map((l) => l.replace(/^[#>*\-\s]+|\*\*/g, "").trim()).find(Boolean) ?? "";
    t = line.split(/(?<=[。！？；!?;])|(?<=\.)\s/)[0].replace(/[。；;.]$/, "").trim();
  }
  return t.length > 40 ? t.slice(0, 40) + "…" : t;
}

/** Thin, synchronous persistence layer. All coordination logic lives in Hub. */
export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    // Databases from before these columns existed.
    const has = (table: string, col: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as any[]).some((c) => c.name === col);
    if (!has("agent_state", "mcp_seen_at")) this.db.exec("ALTER TABLE agent_state ADD COLUMN mcp_seen_at INTEGER");
    if (!has("tasks", "folder")) this.db.exec("ALTER TABLE tasks ADD COLUMN folder TEXT");
    if (!has("tasks", "archived_at")) this.db.exec("ALTER TABLE tasks ADD COLUMN archived_at INTEGER");
    if (!has("tasks", "from_folder")) this.db.exec("ALTER TABLE tasks ADD COLUMN from_folder TEXT");
    if (!has("tasks", "to_folder")) this.db.exec("ALTER TABLE tasks ADD COLUMN to_folder TEXT");
    if (!has("tasks", "title")) this.db.exec("ALTER TABLE tasks ADD COLUMN title TEXT");
  }

  close() {
    this.db.close();
  }

  private nextSeq(key: string): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as any;
    const n = row ? Number(row.value) + 1 : 1;
    this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(n));
    return n;
  }

  newBatchId(): string {
    return `b${this.nextSeq("batch_seq")}`;
  }

  // tasks
  createTask(t: NewTask): Task {
    const res = this.db
      .prepare(
        "INSERT INTO tasks(parent, batch, from_agent, from_session, to_agent, to_session, folder, title, text, status, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)",
      )
      .run(t.parent, t.batch, t.from_agent, t.from_session, t.to_agent, t.to_session, t.folder ?? null, titleFrom(t.text, t.title), t.text, t.created_at);
    return this.task(Number(res.lastInsertRowid))!;
  }
  task(id: number): Task | undefined {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return r ? toTask(r) : undefined;
  }
  /** Tasks assigned to an agent in one of the given states, oldest first. */
  tasksTo(agent: string, ...status: TaskStatus[]): Task[] {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE to_agent = ? AND status IN (${status.map(() => "?").join(",")}) ORDER BY id`)
      .all(agent, ...status)
      .map(toTask);
  }
  /** Finished tasks an agent sent whose results it has not received yet, oldest first. */
  unseenResults(agent: string): Task[] {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE from_agent = ? AND result_seen = 0 AND status IN ('done','failed','canceled') ORDER BY id`)
      .all(agent)
      .map(toTask);
  }
  batch(batch: string): Task[] {
    return this.db.prepare("SELECT * FROM tasks WHERE batch = ? ORDER BY id").all(batch).map(toTask);
  }
  children(id: number): Task[] {
    return this.db.prepare("SELECT * FROM tasks WHERE parent = ? ORDER BY id").all(id).map(toTask);
  }
  /** Open tasks, then the most recent finished ones that are not archived. */
  listTasks(recent = 100): Task[] {
    return this.db
      .prepare(
        "SELECT * FROM tasks WHERE status IN ('queued','working') UNION SELECT * FROM (SELECT * FROM tasks WHERE status IN ('done','failed','canceled') AND archived_at IS NULL ORDER BY id DESC LIMIT ?) ORDER BY id DESC",
      )
      .all(recent)
      .map(toTask);
  }
  /** Archived tasks, most recently archived first. */
  archivedTasks(limit = 200): Task[] {
    return this.db.prepare("SELECT * FROM tasks WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC LIMIT ?").all(limit).map(toTask);
  }
  /** Archive finished tasks: the given ones, or all of them. Returns the ids archived. */
  archive(ids: number[] | null, now: number): number[] {
    const where = "status IN ('done','failed','canceled') AND archived_at IS NULL";
    const rows = (ids
      ? this.db.prepare(`SELECT id FROM tasks WHERE ${where} AND id IN (${ids.map(() => "?").join(",") || "NULL"})`).all(...ids)
      : this.db.prepare(`SELECT id FROM tasks WHERE ${where}`).all()) as any[];
    const out = rows.map((r) => Number(r.id));
    const upd = this.db.prepare("UPDATE tasks SET archived_at = ? WHERE id = ?");
    for (const id of out) upd.run(now, id);
    return out;
  }
  unarchive(id: number) {
    this.db.prepare("UPDATE tasks SET archived_at = NULL WHERE id = ?").run(id);
  }
  /** The conversation a task was delivered into (it opened a new one). */
  setTaskSession(id: number, session: string) {
    this.db.prepare("UPDATE tasks SET to_session = ? WHERE id = ?").run(session, id);
  }
  /** Record where each side works; a folder already known is kept. */
  setFolders(id: number, from: string | null, to: string | null) {
    this.db.prepare("UPDATE tasks SET from_folder = COALESCE(from_folder, ?), to_folder = COALESCE(to_folder, ?) WHERE id = ?").run(from, to, id);
  }
  /** The folder a conversation was last seen working in, from earlier tasks. */
  folderOfSession(session: string): string | undefined {
    const r = this.db
      .prepare(
        "SELECT f FROM (SELECT id, to_folder AS f FROM tasks WHERE to_session = ? AND to_folder IS NOT NULL UNION ALL SELECT id, from_folder AS f FROM tasks WHERE from_session = ? AND from_folder IS NOT NULL) ORDER BY id DESC LIMIT 1",
      )
      .get(session, session) as any;
    return r?.f ?? undefined;
  }
  /** The agent a conversation belongs to, from the tasks that went to or came from it. */
  agentOfSession(session: string): string | undefined {
    const r = this.db
      .prepare("SELECT to_agent AS a FROM tasks WHERE to_session = ? UNION ALL SELECT from_agent AS a FROM tasks WHERE from_session = ? LIMIT 1")
      .get(session, session) as any;
    return r?.a ?? undefined;
  }
  /** Open tasks sent from a conversation: their answers go back into it. */
  openFrom(agent: string, session: string): Task[] {
    return this.db
      .prepare("SELECT * FROM tasks WHERE from_agent = ? AND from_session = ? AND status IN ('queued','working') ORDER BY id")
      .all(agent, session)
      .map(toTask);
  }
  markDelivered(id: number, now: number) {
    this.db.prepare("UPDATE tasks SET status = 'working', delivered_at = ? WHERE id = ? AND status = 'queued'").run(now, id);
  }
  finishTask(id: number, status: TaskStatus, result: string, auto: boolean, now: number) {
    this.db.prepare("UPDATE tasks SET status = ?, result = ?, result_auto = ?, finished_at = ? WHERE id = ?").run(status, result, auto ? 1 : 0, now, id);
  }
  markResultSeen(id: number) {
    this.db.prepare("UPDATE tasks SET result_seen = 1 WHERE id = ?").run(id);
  }

  // agent state (persisted parts only; volatile state lives in Hub)
  session(agentId: string): string | undefined {
    const r = this.db.prepare("SELECT session FROM agent_state WHERE agent_id = ?").get(agentId) as any;
    return r?.session ?? undefined;
  }
  setSession(agentId: string, session: string) {
    this.db
      .prepare("INSERT INTO agent_state(agent_id, session) VALUES(?, ?) ON CONFLICT(agent_id) DO UPDATE SET session = excluded.session")
      .run(agentId, session);
  }
  /** When the agent last called the MCP endpoint: survives restarts, so "connected" does too. */
  mcpSeenAt(agentId: string): number | null {
    const r = this.db.prepare("SELECT mcp_seen_at FROM agent_state WHERE agent_id = ?").get(agentId) as any;
    return r?.mcp_seen_at == null ? null : Number(r.mcp_seen_at);
  }
  setMcpSeenAt(agentId: string, at: number) {
    this.db
      .prepare("INSERT INTO agent_state(agent_id, mcp_seen_at) VALUES(?, ?) ON CONFLICT(agent_id) DO UPDATE SET mcp_seen_at = excluded.mcp_seen_at")
      .run(agentId, at);
  }
  /** Forget an agent's runtime state (remembered session, last MCP call). */
  clearAgentState(agentId: string) {
    this.db.prepare("DELETE FROM agent_state WHERE agent_id = ?").run(agentId);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}
