import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Mode = "normal" | "notify" | "parallel";
export type Kind = "message" | "submission" | "system" | "auto";

export interface Message {
  id: number;
  thread_id: string;
  author: string;
  text: string;
  mentions: string[];
  mode: Mode;
  urgent: boolean;
  kind: Kind;
  round_id: string | null;
  created_at: number;
}

export interface Thread {
  id: string;
  title: string;
  created_by: string;
  created_at: number;
  agent_turns: number;
  limit_hit: boolean;
}

export interface Round {
  id: string;
  thread_id: string;
  created_by: string;
  targets: string[];
  status: "open" | "closed";
  deadline: number | null;
  created_at: number;
  closed_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS threads(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  agent_turns INTEGER NOT NULL DEFAULT 0, limit_hit INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS participants(
  thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, PRIMARY KEY(thread_id, agent_id));
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL,
  mentions TEXT NOT NULL, mode TEXT NOT NULL, urgent INTEGER NOT NULL, kind TEXT NOT NULL,
  round_id TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, id);
CREATE TABLE IF NOT EXISTS cursors(
  agent_id TEXT NOT NULL, thread_id TEXT NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY(agent_id, thread_id));
CREATE TABLE IF NOT EXISTS rounds(
  id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_by TEXT NOT NULL, targets TEXT NOT NULL,
  status TEXT NOT NULL, deadline INTEGER, created_at INTEGER NOT NULL, closed_at INTEGER);
CREATE TABLE IF NOT EXISTS agent_state(
  agent_id TEXT PRIMARY KEY, pending_wake INTEGER NOT NULL DEFAULT 0, session TEXT);
`;

function toMessage(r: any): Message {
  return {
    id: Number(r.id),
    thread_id: r.thread_id,
    author: r.author,
    text: r.text,
    mentions: JSON.parse(r.mentions),
    mode: r.mode,
    urgent: !!r.urgent,
    kind: r.kind,
    round_id: r.round_id ?? null,
    created_at: Number(r.created_at),
  };
}

function toThread(r: any): Thread {
  return { ...r, created_at: Number(r.created_at), agent_turns: Number(r.agent_turns), limit_hit: !!r.limit_hit };
}

function toRound(r: any): Round {
  return {
    ...r,
    targets: JSON.parse(r.targets),
    deadline: r.deadline == null ? null : Number(r.deadline),
    created_at: Number(r.created_at),
    closed_at: r.closed_at == null ? null : Number(r.closed_at),
  };
}

/** Thin, synchronous persistence layer. All coordination logic lives in Hub. */
export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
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

  // threads
  createThread(title: string, createdBy: string, now: number): Thread {
    const id = `t${this.nextSeq("thread_seq")}`;
    this.db.prepare("INSERT INTO threads(id, title, created_by, created_at) VALUES(?, ?, ?, ?)").run(id, title, createdBy, now);
    return this.getThread(id)!;
  }
  getThread(id: string): Thread | undefined {
    const r = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id);
    return r ? toThread(r) : undefined;
  }
  listThreads(): Thread[] {
    return this.db.prepare("SELECT * FROM threads ORDER BY created_at DESC").all().map(toThread);
  }
  setThreadTurns(id: string, turns: number, limitHit: boolean) {
    this.db.prepare("UPDATE threads SET agent_turns = ?, limit_hit = ? WHERE id = ?").run(turns, limitHit ? 1 : 0, id);
  }

  // participants
  addParticipant(threadId: string, agentId: string) {
    this.db.prepare("INSERT OR IGNORE INTO participants(thread_id, agent_id) VALUES(?, ?)").run(threadId, agentId);
  }
  participants(threadId: string): string[] {
    return this.db.prepare("SELECT agent_id FROM participants WHERE thread_id = ?").all(threadId).map((r: any) => r.agent_id);
  }
  threadsOf(agentId: string): string[] {
    return this.db.prepare("SELECT thread_id FROM participants WHERE agent_id = ?").all(agentId).map((r: any) => r.thread_id);
  }

  // messages
  insertMessage(m: Omit<Message, "id">): Message {
    const res = this.db
      .prepare(
        "INSERT INTO messages(thread_id, author, text, mentions, mode, urgent, kind, round_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(m.thread_id, m.author, m.text, JSON.stringify(m.mentions), m.mode, m.urgent ? 1 : 0, m.kind, m.round_id, m.created_at);
    return { ...m, id: Number(res.lastInsertRowid) };
  }
  messages(threadId: string, afterId = 0, limit = 1000): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE thread_id = ? AND id > ? ORDER BY id LIMIT ?")
      .all(threadId, afterId, limit)
      .map(toMessage);
  }
  lastMessages(threadId: string, limit: number): Message[] {
    return this.db
      .prepare("SELECT * FROM (SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id")
      .all(threadId, limit)
      .map(toMessage);
  }
  messageCount(threadId: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").get(threadId) as any).n);
  }
  roundSubmissions(roundId: string): Message[] {
    return this.db.prepare("SELECT * FROM messages WHERE round_id = ? AND kind = 'submission' ORDER BY id").all(roundId).map(toMessage);
  }

  // cursors
  cursor(agentId: string, threadId: string): number {
    const r = this.db.prepare("SELECT last_seen FROM cursors WHERE agent_id = ? AND thread_id = ?").get(agentId, threadId) as any;
    return r ? Number(r.last_seen) : 0;
  }
  setCursor(agentId: string, threadId: string, lastSeen: number) {
    this.db
      .prepare(
        "INSERT INTO cursors(agent_id, thread_id, last_seen) VALUES(?, ?, ?) ON CONFLICT(agent_id, thread_id) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)",
      )
      .run(agentId, threadId, lastSeen);
  }

  // rounds
  createRound(threadId: string, createdBy: string, targets: string[], deadline: number | null, now: number): Round {
    const id = `r${this.nextSeq("round_seq")}`;
    this.db
      .prepare("INSERT INTO rounds(id, thread_id, created_by, targets, status, deadline, created_at) VALUES(?, ?, ?, ?, 'open', ?, ?)")
      .run(id, threadId, createdBy, JSON.stringify(targets), deadline, now);
    return this.getRound(id)!;
  }
  getRound(id: string): Round | undefined {
    const r = this.db.prepare("SELECT * FROM rounds WHERE id = ?").get(id);
    return r ? toRound(r) : undefined;
  }
  openRounds(threadId?: string): Round[] {
    const rows = threadId
      ? this.db.prepare("SELECT * FROM rounds WHERE status = 'open' AND thread_id = ?").all(threadId)
      : this.db.prepare("SELECT * FROM rounds WHERE status = 'open'").all();
    return rows.map(toRound);
  }
  listRounds(): Round[] {
    return this.db.prepare("SELECT * FROM rounds ORDER BY created_at DESC").all().map(toRound);
  }
  closeRound(id: string, now: number) {
    this.db.prepare("UPDATE rounds SET status = 'closed', closed_at = ? WHERE id = ?").run(now, id);
  }

  // agent state (persisted parts only; volatile state lives in Hub)
  pendingWake(agentId: string): boolean {
    const r = this.db.prepare("SELECT pending_wake FROM agent_state WHERE agent_id = ?").get(agentId) as any;
    return !!r?.pending_wake;
  }
  setPendingWake(agentId: string, pending: boolean) {
    this.db
      .prepare(
        "INSERT INTO agent_state(agent_id, pending_wake) VALUES(?, ?) ON CONFLICT(agent_id) DO UPDATE SET pending_wake = excluded.pending_wake",
      )
      .run(agentId, pending ? 1 : 0);
  }
  session(agentId: string): string | undefined {
    const r = this.db.prepare("SELECT session FROM agent_state WHERE agent_id = ?").get(agentId) as any;
    return r?.session ?? undefined;
  }
  setSession(agentId: string, session: string) {
    this.db
      .prepare("INSERT INTO agent_state(agent_id, session) VALUES(?, ?) ON CONFLICT(agent_id) DO UPDATE SET session = excluded.session")
      .run(agentId, session);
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
