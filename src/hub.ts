import { EventEmitter } from "node:events";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { HUMAN, type AgentConfig, type HubConfig } from "./config.js";
import type { Driver, DriverFactory, TurnResult } from "./drivers/types.js";
import type { OsAdapter } from "./os.js";
import { placeOf, recentClaudeCodeFolder } from "./places.js";
import { TEXTS, type Texts } from "./lang.js";
import { FINISHED, type Store, type Task } from "./store.js";

/** Name used for things the hub itself does. Reserved. */
export const SYSTEM = "hub";

export type AgentStatus = "idle" | "busy" | "listening";

/**
 * What a pull agent's caller takes. Claude Code sessions share one agent; agentama's hooks there say which session
 * is calling, so each takes the answers to the tasks it sent.
 */
export interface Scope {
  /** The conversation calling (Claude Code: its session id). Without it: everything waiting for the agent. */
  session?: string | null;
  /**
   * Only what belongs to that conversation: answers to tasks it sent, tasks sent to it by its id. For the hooks,
   * which take without the agent asking; an agent that calls inbox/wait itself also takes tasks sent to it by name.
   */
  own?: boolean;
}

export interface WaitResult {
  text: string | null;
  /** A newer wait of the same conversation took over (its hook started again). */
  replaced?: boolean;
}

interface Waiter {
  resolve: (r: WaitResult) => void;
  scope?: Scope;
}

interface AgentRuntime {
  id: string;
  config: AgentConfig;
  driver: Driver;
  status: AgentStatus;
  busySince: number | null;
  /** The current turn was started by the hub delivering something (not by the user typing in the app). */
  hubTurn: boolean;
  /** The hub restarted while this agent had tasks in progress: its next turn end answers them. */
  recovering: boolean;
  staleNotified: boolean;
  /** Since when a delivery has been waiting for a pull agent to fetch it. */
  pendingSince: number | null;
  pendingNotified: boolean;
  waiters: Set<Waiter>;
  /** Last time the agent's harness called the MCP endpoint. */
  mcpSeenAt: number | null;
  /** Something in the agent's app waits for the human (e.g. a tool approval), as reported by its driver. */
  attention: string | null;
  /** The task a new conversation is being opened for: it belongs to that conversation as soon as the driver knows its id. */
  opening: number | null;
}

/** A task's or answer's place: the conversation it belongs in, or "new" for a task that opens one. */
type Place = string | null | "new";

export interface SendInput {
  from: string;
  /** Agent ids, or conversation ids of agents. */
  to: string | string[];
  text: string;
  /** A few words naming the matter; names the conversation a new task opens (default: the text's first sentence). */
  title?: string;
  /** With several recipients: deliver all their replies in one message, once every one is finished. */
  together?: boolean;
  /** The task this one serves (default: the sender's newest open task). */
  parent?: number | null;
  /** For a task that opens a new conversation: the folder to work in (default: that of the agent's current one). */
  folder?: string;
  /** The sender's conversation, where the answers go (default: the one the hub follows for the sender). */
  fromSession?: string;
}

export interface HubOptions {
  drivers: Record<string, DriverFactory>;
  os: OsAdapter;
  hubUrl: string;
  now?: () => number;
  log?: (msg: string) => void;
  /** Per-item character cap in deliveries. */
  maxItemChars?: number;
  /** The instruction block a new conversation of this agent starts with. */
  intro?: (agentId: string) => string;
  /** The folder a pull agent's calling conversation works in (default: Claude Code's most recent session). */
  pullFolder?: (agentId: string, app: string) => string | undefined;
}

export class HubError extends Error {}

const APP_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", human: "agentama app", other: "" };

export class Hub extends EventEmitter {
  readonly agents = new Map<string, AgentRuntime>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private dispatchScheduled = false;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;
  private readonly maxItemChars: number;
  /** Conversations an app said are its own (e.g. opened by hand), by id: the agent they belong to. */
  private readonly foundSessions = new Map<string, string>();
  /** The folder each pull-agent conversation works in, as its hooks report it (Claude Code: the session's cwd). */
  private readonly sessionFolders = new Map<string, string>();
  /** Tool calls a hook announced, waiting for the call to arrive (see noteCall). */
  private upcomingCalls: { agent: string; tool: string; key: string; session: string; at: number }[] = [];

  constructor(
    readonly config: HubConfig,
    readonly store: Store,
    private readonly opts: HubOptions,
  ) {
    super();
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.maxItemChars = opts.maxItemChars ?? 4000;
    for (const [id, cfg] of Object.entries(config.agents)) this.agents.set(id, this.createRuntime(id, cfg));
  }

  /** What agentama writes to agents, in the configured language (read on each use: the setting can change). */
  get tx(): Texts {
    return TEXTS[this.config.language ?? "en"];
  }

  private createRuntime(id: string, cfg: AgentConfig): AgentRuntime {
    const factory = this.opts.drivers[cfg.driver];
    if (!factory) throw new HubError(`Agent "${id}" uses unknown driver "${cfg.driver}". Known: ${Object.keys(this.opts.drivers).join(", ")}`);
    const rt: AgentRuntime = {
      id,
      config: cfg,
      driver: undefined as unknown as Driver,
      status: "idle",
      busySince: null,
      hubTurn: false,
      recovering: false,
      staleNotified: false,
      pendingSince: null,
      pendingNotified: false,
      waiters: new Set(),
      mcpSeenAt: this.store.mcpSeenAt(id),
      attention: null,
      opening: null,
    };
    rt.driver = factory({
      agentId: id,
      config: cfg,
      hubUrl: this.opts.hubUrl,
      getSession: () => this.store.session(id) ?? cfg.session,
      setSession: (s) => {
        this.store.setSession(id, s);
        if (this.agents.get(id) !== rt) return;
        if (rt.opening != null) {
          this.store.setTaskSession(rt.opening, s);
          this.emitTask(this.store.task(rt.opening)!);
          this.fillFolders(rt.opening);
          rt.opening = null;
        }
        this.emitAgent(rt);
      },
      turnStarted: () => this.agents.get(id) === rt && this.turnStarted(id),
      turnCompleted: (r) => this.agents.get(id) === rt && this.turnCompleted(id, r),
      attention: (what) => {
        if (this.agents.get(id) !== rt || rt.attention === what) return;
        rt.attention = what;
        this.emitAgent(rt);
      },
      notify: (t, b) => this.opts.os.notify(t, b),
      copy: (t) => this.opts.os.copy(t),
      log: (m) => this.log(`[${id}] ${m}`),
    });
    return rt;
  }

  // ───────────────────────── team changes at runtime ─────────────────────────

  /** Add an agent while the hub runs. The caller persists the config. */
  addAgent(id: string, cfg: AgentConfig) {
    validateAgent(id, cfg, this.opts.drivers);
    if (this.agents.has(id)) throw new HubError(`An agent named "${id}" already exists`);
    const rt = this.createRuntime(id, cfg);
    this.config.agents[id] = cfg;
    this.agents.set(id, rt);
    if (this.started) rt.driver.start?.();
    this.emitAgent(rt);
    this.emit("event", { type: "team" });
    this.scheduleDispatch();
  }

  /** Replace an agent's settings (restarts its driver). */
  async updateAgent(id: string, cfg: AgentConfig) {
    const old = this.agent(id);
    if (id === HUMAN) throw new HubError(`"${HUMAN}" cannot be changed`);
    validateAgent(id, cfg, this.opts.drivers);
    const sessionChanged = (cfg.session ?? null) !== (old.config.session ?? null) || cfg.driver !== old.config.driver;
    await this.disposeRuntime(old);
    if (sessionChanged) this.store.clearAgentState(id);
    const rt = this.createRuntime(id, cfg);
    this.config.agents[id] = cfg;
    this.agents.set(id, rt);
    if (this.started) rt.driver.start?.();
    this.emitAgent(rt);
    this.emit("event", { type: "team" });
    this.scheduleDispatch();
  }

  async removeAgent(id: string) {
    const rt = this.agent(id);
    if (id === HUMAN) throw new HubError(`"${HUMAN}" cannot be removed`);
    await this.disposeRuntime(rt);
    this.agents.delete(id);
    delete this.config.agents[id];
    this.store.clearAgentState(id);
    // Nobody is left to do its open tasks.
    for (const t of this.store.tasksTo(id, "queued", "working")) this.finish(t, "failed", this.tx.removed(id), false);
    this.emit("event", { type: "team" });
  }

  private async disposeRuntime(rt: AgentRuntime) {
    for (const w of rt.waiters) w.resolve({ text: null });
    rt.waiters.clear();
    await rt.driver.stop?.();
  }

  /** The agent called the MCP endpoint: its harness is connected. */
  markSeen(id: string) {
    const rt = this.agents.get(id);
    if (!rt) return;
    const first = rt.mcpSeenAt == null || this.now() - rt.mcpSeenAt > 60_000;
    rt.mcpSeenAt = this.now();
    if (!first) return;
    this.store.setMcpSeenAt(id, rt.mcpSeenAt); // at most once a minute per agent
    this.emitAgent(rt);
  }

  /** A hook in the agent's app said which conversation is active and where it works. */
  noteSession(agentId: string, session: string, folder?: string) {
    if (!this.agents.has(agentId) || !session) return;
    if (folder && isAbsolute(folder)) this.sessionFolders.set(session, folder);
  }

  /**
   * A hook said a conversation is about to call one of agentama's tools with these arguments (Claude Code: MCP
   * requests do not say which session sends them, and a hook that changed the call's input would make auto mode
   * refuse it once). The call, when it arrives, is matched by tool and arguments.
   */
  noteCall(agentId: string, tool: string, args: unknown, session: string) {
    const now = this.now();
    this.upcomingCalls = this.upcomingCalls.filter((c) => now - c.at < CALL_MATCH_MS);
    this.upcomingCalls.push({ agent: agentId, tool, key: callKey(args), session, at: now });
  }

  /** The conversation a hook announced this call from (the most recent match), if any. */
  sessionOfCall(agentId: string, tool: string, args: unknown): string | undefined {
    const now = this.now();
    const key = callKey(args);
    for (let i = this.upcomingCalls.length - 1; i >= 0; i--) {
      const c = this.upcomingCalls[i];
      if (c.agent !== agentId || c.tool !== tool || c.key !== key || now - c.at >= CALL_MATCH_MS) continue;
      this.upcomingCalls.splice(i, 1);
      return c.session;
    }
    return undefined;
  }

  /** Deliver text straight into a push agent's session (e.g. its setup instructions), as a turn of its own. */
  sendDirect(id: string, text: string) {
    const rt = this.agent(id);
    if (!rt.driver.capabilities.pushes) throw new HubError(`${id} cannot receive messages directly; paste the text instead`);
    if (rt.status === "busy") throw new HubError(`${id} is busy; try again when its turn has ended`);
    this.setBusy(rt, false);
    rt.driver.send(text).catch((err: Error) => {
      this.log(`[${id}] send failed: ${err.message}`);
      this.emit("event", { type: "error", agent: id, error: err.message });
      if (rt.status === "busy") this.setIdle(rt);
    });
  }

  start(tickMs = 5000) {
    this.started = true;
    this.stopped = false;
    this.recoverInterruptedTasks();
    // Tasks from before folders were recorded: what their conversations say (no guessing for pull agents).
    for (const t of this.store.listTasks()) if (!t.from_folder || !t.to_folder) this.fillFolders(t.id, true);
    for (const rt of this.agents.values()) rt.driver.start?.();
    this.timer = setInterval(() => this.tick(), tickMs);
    this.timer.unref?.();
    this.scheduleDispatch();
  }

  /**
   * Tasks a previous hub process delivered and that are still open. A headless run (exec) died with that process:
   * the sender is told to send it again. In an app (Codex, Antigravity…) the turn goes on: the next turn end answers.
   */
  private recoverInterruptedTasks() {
    for (const rt of this.agents.values()) {
      if (!rt.driver.capabilities.pushes || !rt.driver.capabilities.detectsCompletion) continue;
      const open = this.store.tasksTo(rt.id, "working");
      if (!open.length) continue;
      if (rt.config.driver === "exec") {
        for (const t of open) this.finish(t, "failed", this.tx.restarted(rt.id), false);
      } else {
        rt.recovering = true;
      }
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.started = false;
    this.stopped = true;
    for (const rt of this.agents.values()) await this.disposeRuntime(rt);
  }

  private agent(id: string): AgentRuntime {
    const rt = this.agents.get(id);
    if (!rt) throw new HubError(`Unknown agent "${id}". Known agents: ${[...this.agents.keys()].join(", ")}`);
    return rt;
  }

  /** The conversation an agent is in right now, if the hub knows it. */
  sessionOf(id: string): string | null {
    return this.store.session(id) ?? this.agents.get(id)?.config.session ?? null;
  }

  /** An agent id, or the conversation id of one. */
  resolveAgent(ref: string): string {
    return this.resolveRef(ref).agent;
  }

  /**
   * An agent name, or one of an agent's conversations: its current one, one agentama delivered into before, or one
   * its app said is its own (see sendAsync).
   */
  private resolveRef(ref: string): { agent: string; session: string | null } {
    const found = this.tryResolveRef(ref);
    if (found) return found;
    throw new HubError(`No agent named or in conversation "${ref}". Agents: ${[...this.agents.keys()].join(", ")}`);
  }

  private tryResolveRef(ref: string): { agent: string; session: string | null } | undefined {
    const r = ref.replace(/^@/, "").trim();
    if (this.agents.has(r)) return { agent: r, session: null };
    for (const id of this.agents.keys()) if (this.sessionOf(id) === r) return { agent: id, session: r };
    const owner = this.store.agentOfSession(r) ?? this.foundSessions.get(r);
    if (owner && this.agents.has(owner)) return { agent: owner, session: r };
    return undefined;
  }

  /** Ask the agents' apps whose conversation this is. The first agent whose app has it gets it. */
  private async findSession(ref: string): Promise<void> {
    const r = ref.replace(/^@/, "").trim();
    if (!r || this.tryResolveRef(r)) return;
    for (const rt of this.agents.values()) {
      if (!rt.driver.capabilities.pushes || !rt.driver.hasConversation) continue;
      const has = await rt.driver.hasConversation(r).catch(() => false);
      if (has && this.agents.get(rt.id) === rt) {
        this.foundSessions.set(r, rt.id);
        this.log(`conversation ${r} belongs to ${rt.id}`);
        return;
      }
    }
  }

  /**
   * The conversation the sender is calling from, where its answers belong. The hub follows one conversation per
   * agent, but the user may be talking to the agent in another one: the app knows which has a turn running.
   */
  private async callerSession(agentId: string): Promise<string | undefined> {
    const rt = this.agents.get(agentId);
    if (!rt?.driver.capabilities.pushes || !rt.driver.runningConversations) return undefined;
    const running = await rt.driver.runningConversations().catch(() => [] as string[]);
    const cur = this.sessionOf(agentId);
    if (!running.length || (cur && running.includes(cur))) return undefined;
    return running[0];
  }

  /** The conversation an agent is calling from: the one with a turn running, else the one agentama follows. */
  async callerConversation(agentId: string): Promise<string | null> {
    return (await this.callerSession(agentId)) ?? this.sessionOf(agentId);
  }

  /**
   * send() for calls from outside (MCP, HTTP): first asks the apps about conversation ids agentama has not seen,
   * and which conversation the sender is calling from.
   */
  async sendAsync(input: SendInput): Promise<Task[]> {
    const refs = (Array.isArray(input.to) ? input.to : [input.to]).map((x) => String(x ?? ""));
    for (const r of refs) await this.findSession(r);
    const fromSession = input.fromSession ?? (await this.callerSession(input.from));
    return this.send(fromSession ? { ...input, fromSession } : input);
  }

  /** The agent's driver opens a new conversation for each new task. */
  opensConversations(rt: AgentRuntime): boolean {
    return rt.driver.capabilities.pushes && !!rt.driver.openConversation && rt.config.new_conversations !== false;
  }

  /** The conversation of `agent` an earlier task in this chain went to: a hand-back belongs there, not in a new one. */
  private matterSession(parent: Task | undefined, agent: string): string | null {
    for (let cur = parent, n = 0; cur && n < 100; cur = cur.parent != null ? this.store.task(cur.parent) : undefined, n++) {
      if (cur.to_agent === agent && cur.to_session) return cur.to_session;
      if (cur.from_agent === agent && cur.from_session) return cur.from_session;
    }
    return null;
  }

  // ───────────────────────── tasks ─────────────────────────

  private depth(t: Task | undefined): number {
    let d = 0;
    for (let cur = t; cur?.parent != null && d < 100; cur = this.store.task(cur.parent)) d++;
    return d;
  }

  /** Hand a task to one or more agents. Their replies come back to the sender. */
  send(input: SendInput): Task[] {
    const from = input.from;
    this.agent(from);
    const text = (input.text ?? "").trim();
    if (!text) throw new HubError("text is required");
    const refs = (Array.isArray(input.to) ? input.to : [input.to]).filter((x) => String(x ?? "").trim());
    if (!refs.length) throw new HubError("to is required: an agent name or conversation id");
    const targets = new Map<string, string | null>();
    for (const r of refs) {
      const { agent, session } = this.resolveRef(String(r));
      if (!targets.has(agent) || session) targets.set(agent, session);
    }
    const to = [...targets.keys()];
    if (to.includes(from)) throw new HubError("You cannot send a task to yourself");
    const folder = input.folder?.trim() ? checkFolder(input.folder) : null;
    const fromSession = input.fromSession?.trim() || this.sessionOf(from);

    let parent: Task | undefined;
    if (input.parent != null) {
      parent = this.store.task(input.parent);
      if (!parent || parent.to_agent !== from) throw new HubError(`Task #${input.parent} is not one of your tasks`);
    } else if (input.parent === undefined && from !== HUMAN) {
      // A task being worked on in another conversation of the sender is about something else.
      parent = this.store
        .tasksTo(from, "working")
        .filter((t) => !input.fromSession || t.to_session == null || t.to_session === fromSession)
        .at(-1);
    }
    if (parent && this.depth(parent) + 1 > this.config.maxTaskDepth) {
      throw new HubError(
        `Too many hand-offs: task #${parent.id} is already ${this.depth(parent) + 1} levels deep. ` +
          `Answer it yourself with reply, or ask the human.`,
      );
    }

    // Where each task goes: the conversation named, the one this matter is already in, or a new one.
    const where = new Map<string, string | null>();
    for (const agent of to) {
      const rt = this.agent(agent);
      const opens = this.opensConversations(rt);
      // A pull agent (Claude Code) has no conversation agentama follows: a task in a chain one of its sessions
      // started goes back to that session, whose hooks bring it in.
      const pulls = !rt.driver.capabilities.pushes;
      const session =
        targets.get(agent) ?? (opens ? this.matterSession(parent, agent) : ((pulls ? this.matterSession(parent, agent) : null) ?? this.sessionOf(agent)));
      if (folder && (!opens || session)) {
        throw new HubError(
          opens
            ? `folder only applies to a task that opens a new conversation; this one goes to ${agent}'s conversation ${session}`
            : `${agent} cannot open new conversations, so folder does not apply`,
        );
      }
      where.set(agent, session);
    }

    const now = this.now();
    const tasks = this.store.transaction(() => {
      const batch = input.together && to.length > 1 ? this.store.newBatchId() : null;
      return to.map((agent) =>
        this.store.createTask({
          parent: parent?.id ?? null,
          batch,
          from_agent: from,
          from_session: fromSession,
          to_agent: agent,
          to_session: where.get(agent) ?? null,
          folder,
          title: input.title,
          text,
          created_at: now,
        }),
      );
    });
    for (const t of tasks) {
      this.emitTask(t);
      this.fillFolders(t.id);
    }
    this.scheduleDispatch();
    return tasks;
  }

  /** The assignee answers a task. The answer goes back to the sender. */
  reply(agentId: string, taskId: number, text: string): Task {
    const rt = this.agent(agentId);
    const t = this.store.task(taskId);
    if (!t) throw new HubError(`Unknown task #${taskId}`);
    if (t.to_agent !== agentId) throw new HubError(`Task #${taskId} is ${t.to_agent}'s, not yours`);
    if (FINISHED.includes(t.status)) throw new HubError(`Task #${taskId} is already ${t.status}`);
    if (!text?.trim()) throw new HubError("text is required");
    const done = this.finish(t, "done", text.trim(), false);
    // Drivers that cannot tell when a turn ends: answering the last open task ends it.
    if (!rt.driver.capabilities.detectsCompletion && rt.status === "busy" && !this.store.tasksTo(agentId, "working").length) this.setIdle(rt);
    return done;
  }

  /** The human gives up on a task. The sender is told. */
  cancel(taskId: number, by = HUMAN): Task {
    const t = this.store.task(taskId);
    if (!t) throw new HubError(`Unknown task #${taskId}`);
    if (FINISHED.includes(t.status)) throw new HubError(`Task #${taskId} is already ${t.status}`);
    return this.finish(t, "canceled", this.tx.canceledBy(by), false);
  }

  /** The human puts finished tasks away: the given ones, or every finished one. Open tasks are left alone. */
  archive(ids?: number[]): number[] {
    for (const id of ids ?? []) {
      const t = this.store.task(id);
      if (!t) throw new HubError(`Unknown task #${id}`);
      if (!FINISHED.includes(t.status)) throw new HubError(`Task #${id} is still open; cancel it first`);
    }
    const done = this.store.transaction(() => this.store.archive(ids ?? null, this.now()));
    if (done.length) this.emit("event", { type: "archived", ids: done });
    return done;
  }

  unarchive(taskId: number): Task {
    if (!this.store.task(taskId)) throw new HubError(`Unknown task #${taskId}`);
    this.store.unarchive(taskId);
    const t = this.store.task(taskId)!;
    this.emitTask(t);
    return t;
  }

  private finish(t: Task, status: Task["status"], result: string, auto: boolean): Task {
    this.store.finishTask(t.id, status, result, auto, this.now());
    const done = this.store.task(t.id)!;
    this.emitTask(done);
    this.scheduleDispatch();
    return done;
  }

  // ───────────────────────── delivery ─────────────────────────

  /**
   * What is waiting for an agent: results of tasks it sent (a batch only once all of it is finished),
   * and new tasks for it (at most `maxTasks`). With a scope: what the calling conversation may take.
   */
  private pending(agentId: string, maxTasks = Infinity, scope?: Scope): { results: Task[][]; tasks: Task[] } {
    const s = scope?.session || null;
    const mine = (session: string | null) => !s || session === s || (session == null && !scope?.own);
    const results: Task[][] = [];
    const seenBatches = new Set<string>();
    for (const t of this.store.unseenResults(agentId)) {
      if (!mine(t.from_session)) continue;
      if (!t.batch) {
        results.push([t]);
        continue;
      }
      if (seenBatches.has(t.batch)) continue;
      seenBatches.add(t.batch);
      const all = this.store.batch(t.batch);
      if (all.every((x) => FINISHED.includes(x.status))) results.push(all.filter((x) => !x.result_seen));
    }
    const queued = this.store.tasksTo(agentId, "queued").filter((t) => mine(t.to_session));
    const tasks = Number.isFinite(maxTasks) ? queued.slice(0, maxTasks) : queued;
    return { results, tasks };
  }

  hasPending(agentId: string): boolean {
    const p = this.pending(agentId, 1);
    return p.results.length > 0 || p.tasks.length > 0;
  }

  /** Take what is waiting for an agent: marks it delivered and returns the message (empty when nothing waits). */
  takeInbox(agentId: string, maxTasks = Infinity, scope?: Scope): { text: string; tasks: Task[] } {
    const { results, tasks } = this.pending(agentId, maxTasks, scope);
    return this.take(agentId, results, tasks, scope?.session || null);
  }

  /** `session`: the conversation taking it; a task sent to the agent by name now belongs there. */
  private take(agentId: string, results: Task[][], tasks: Task[], session: string | null = null): { text: string; tasks: Task[] } {
    const rt = this.agents.get(agentId);
    if (!results.length && !tasks.length) return { text: "", tasks: [] };
    const now = this.now();
    this.store.transaction(() => {
      for (const group of results) for (const t of group) this.store.markResultSeen(t.id);
      for (const t of tasks) {
        this.store.markDelivered(t.id, now);
        if (session && !t.to_session) this.store.setTaskSession(t.id, session);
      }
    });
    for (const t of tasks) {
      this.emitTask(this.store.task(t.id)!);
      this.fillFolders(t.id);
    }
    if (rt) {
      rt.pendingSince = null;
      rt.pendingNotified = false;
    }
    return { text: this.formatDelivery(agentId, results, tasks), tasks };
  }

  private who(id: string, session: string | null): string {
    const rt = this.agents.get(id);
    const app = APP_LABEL[rt ? appOf(rt.config) : "other"] ?? "";
    const where = [app, session ? this.tx.conversation(session) : ""].filter(Boolean).join(", ");
    return `${id}${where ? ` (${where})` : ""}`;
  }

  private clip(text: string, taskId: number): string {
    return text.length > this.maxItemChars ? text.slice(0, this.maxItemChars) + this.tx.truncated(taskId) : text;
  }

  formatDelivery(agentId: string, results: Task[][], tasks: Task[]): string {
    const tx = this.tx;
    const parts = [tx.deliveryHeader(agentId)];
    for (const t of tasks) {
      parts.push(`${tx.taskHeader(t.id, this.who(t.from_agent, t.from_session))}\n${this.clip(t.text, t.id)}\n${tx.answerHint(t.id, t.from_agent)}`);
    }
    for (const group of results) {
      if (group.length === 1 && !group[0].batch) {
        const t = group[0];
        parts.push(`${tx.resultHeader(t.status, t.id, this.who(t.to_agent, t.to_session))}\n${tx.youAsked} ${short(t.text)}\n\n${this.clip(t.result ?? "", t.id)}`);
      } else {
        parts.push(
          `${tx.batchHeader(group.length, group.map((t) => "#" + t.id).join(", "))}\n${tx.youAsked} ${short(group[0].text)}\n\n` +
            group.map((t) => `#${t.id} ${t.to_agent}${t.status === "done" ? "" : ` [${t.status}]`}:\n${this.clip(t.result ?? "", t.id)}`).join("\n\n"),
        );
      }
    }
    if (!tasks.length) parts.push(tx.actOnReplies);
    return parts.join("\n\n");
  }

  scheduleDispatch() {
    if (this.dispatchScheduled) return;
    this.dispatchScheduled = true;
    setImmediate(() => {
      this.dispatchScheduled = false;
      if (!this.stopped) this.dispatch(); // not after stop(): the store may be closed by then
    });
  }

  private dispatch() {
    for (const rt of this.agents.values()) {
      if (rt.config.driver === "human") {
        this.deliverToHuman(rt);
        continue;
      }

      // An agent blocked in wait() gets what is waiting directly, whatever its driver. Waits of a conversation go
      // first: what is theirs must not go to a wait that takes anything (one without a conversation).
      if (rt.waiters.size) {
        const rank = (w: Waiter) => (w.scope?.session ? (w.scope.own ? 0 : 1) : 2);
        let gave = false;
        for (const w of [...rt.waiters].sort((a, b) => rank(a) - rank(b))) {
          const { text } = this.takeInbox(rt.id, Infinity, w.scope);
          if (!text) continue;
          rt.waiters.delete(w);
          gave = true;
          w.resolve({ text });
        }
        if (gave) {
          if (!rt.waiters.size && !rt.driver.capabilities.pushes) rt.status = "idle";
          this.emitAgent(rt);
          continue;
        }
      }

      if (!rt.driver.capabilities.pushes) continue; // pull agents fetch with wait/inbox; tick() nudges the human
      if (rt.status === "busy") continue; // delivered when the current turn ends
      this.deliverToPush(rt);
    }
  }

  /** Where a waiting task or answer belongs, for an agent whose tasks may open new conversations. */
  private placeOfTask(t: Task): Place {
    return t.to_session ?? "new";
  }

  /**
   * One delivery to an idle push agent. Everything for its current conversation goes first (one new task per
   * turn, so the turn's final answer belongs to it). The agent moves to another conversation, or opens a new
   * one, only once nothing is open in the current one: no task it is working on, no answer it is waiting for.
   */
  private deliverToPush(rt: AgentRuntime) {
    const { results, tasks } = this.pending(rt.id);
    if (!results.length && !tasks.length) return;
    let cur = this.sessionOf(rt.id);
    if (this.opensConversations(rt)) {
      const resultPlace = (g: Task[]): Place => g[0].from_session ?? cur;
      const here = (p: Place) => p !== "new" && (p == null || p === cur);
      if (!results.some((g) => here(resultPlace(g))) && !tasks.some((t) => here(this.placeOfTask(t)))) {
        if (this.engaged(rt, cur)) return; // the rest waits until the current conversation's work is done
        const next = [...results.map((g) => ({ id: g[0].id, place: resultPlace(g), task: undefined as Task | undefined })), ...tasks.map((t) => ({ id: t.id, place: this.placeOfTask(t), task: t }))].sort(
          (a, b) => a.id - b.id,
        )[0];
        if (next.place === "new") return void this.openFor(rt, next.task!);
        this.log(`[${rt.id}] back to conversation ${next.place}`);
        this.store.setSession(rt.id, next.place!);
        cur = next.place;
        this.emitAgent(rt);
      }
      this.deliver(
        rt,
        results.filter((g) => here(resultPlace(g))),
        tasks.filter((t) => here(this.placeOfTask(t))).slice(0, 1),
      );
      return;
    }
    this.deliver(rt, results, tasks.slice(0, 1));
  }

  /** Something in this conversation is still open: a task delivered into it, or an answer it waits for. */
  private engaged(rt: AgentRuntime, session: string | null): boolean {
    if (!session) return false;
    return this.store.tasksTo(rt.id, "working").some((t) => t.to_session == null || t.to_session === session) || this.store.openFrom(rt.id, session).length > 0;
  }

  private deliver(rt: AgentRuntime, results: Task[][], tasks: Task[]) {
    const { text } = this.take(rt.id, results, tasks);
    if (!text) return;
    this.setBusy(rt, true);
    this.log(`deliver to ${rt.id} via ${rt.config.driver}${tasks.length ? ` (task #${tasks[0].id})` : ""}`);
    rt.driver.send(text).catch((err: Error) => {
      this.log(`[${rt.id}] send failed: ${err.message}`);
      this.opts.os.notify(`agentama: could not reach ${rt.id}`, err.message);
      this.emit("event", { type: "error", agent: rt.id, error: err.message });
      for (const t of tasks) this.finish(this.store.task(t.id)!, "failed", this.tx.couldNotDeliver(rt.id, err.message), false);
      if (rt.status === "busy") this.setIdle(rt);
    });
  }

  /** Open a new conversation of the agent for a task, in the folder asked for or the current conversation's. */
  private openFor(rt: AgentRuntime, task: Task) {
    const { text } = this.take(rt.id, [], [task]);
    this.setBusy(rt, true);
    rt.opening = task.id;
    const cur = this.sessionOf(rt.id);
    void (async () => {
      let folder = task.folder ?? undefined;
      if (!folder && cur) folder = await rt.driver.folderOf?.(cur).catch(() => undefined);
      folder ??= rt.config.cwd;
      if (folder) {
        this.store.setFolders(task.id, null, folder);
        this.emitTask(this.store.task(task.id)!);
      }
      this.log(`deliver to ${rt.id} via ${rt.config.driver} (task #${task.id}) in a new conversation${folder ? ` in ${folder}` : ""}`);
      await rt.driver.openConversation!({
        text,
        intro: this.opts.intro?.(rt.id) ?? "",
        folder,
        title: task.title,
        lang: this.config.language,
      });
      if (rt.opening === task.id) {
        rt.opening = null;
        throw new Error("the app did not say which conversation it opened");
      }
    })().catch((err: Error) => {
      rt.opening = null;
      this.log(`[${rt.id}] could not open a conversation: ${err.message}`);
      this.opts.os.notify(`agentama: could not start ${rt.id}`, err.message);
      this.emit("event", { type: "error", agent: rt.id, error: err.message });
      const t = this.store.task(task.id)!;
      if (!FINISHED.includes(t.status)) this.finish(t, "failed", this.tx.couldNotOpen(rt.id, err.message), false);
      if (rt.status === "busy") this.setIdle(rt);
    });
  }

  /** The human gets notifications; tasks for the human wait on the board until answered there. */
  private deliverToHuman(rt: AgentRuntime) {
    const { results, tasks } = this.pending(rt.id);
    if (!results.length && !tasks.length) return;
    const now = this.now();
    for (const group of results) {
      for (const t of group) this.store.markResultSeen(t.id);
      const first = group[0];
      this.opts.os.notify(
        group.length > 1 ? `agentama: all ${group.length} replies are in` : `agentama: ${first.to_agent} ${first.status === "done" ? "replied" : first.status}`,
        group.length > 1 ? `#${first.id} ${first.title}` : `#${first.id} ${first.title} — ${short(first.result ?? "")}`,
      );
    }
    for (const t of tasks) {
      this.store.markDelivered(t.id, now);
      this.emitTask(this.store.task(t.id)!);
      this.opts.os.notify(`agentama: ${t.from_agent} asks you`, `#${t.id} ${t.title}`);
    }
    this.emit("event", { type: "human_attention" });
  }

  private setBusy(rt: AgentRuntime, hubTurn: boolean) {
    rt.status = "busy";
    rt.busySince = this.now();
    rt.hubTurn = hubTurn;
    rt.staleNotified = false;
    this.emitAgent(rt);
  }

  private setIdle(rt: AgentRuntime) {
    rt.status = !rt.driver.capabilities.pushes && rt.waiters.size ? "listening" : "idle";
    rt.busySince = null;
    rt.hubTurn = false;
    rt.recovering = false;
    rt.staleNotified = false;
    rt.attention = null;
    this.emitAgent(rt);
    this.scheduleDispatch();
  }

  /** A turn began in the agent's app. If the hub did not start it, the user did. */
  turnStarted(agentId: string) {
    const rt = this.agent(agentId);
    if (rt.status === "busy") return;
    this.setBusy(rt, rt.recovering);
  }

  turnCompleted(agentId: string, result: TurnResult = {}) {
    const rt = this.agent(agentId);
    if (result.error) {
      this.log(`[${agentId}] turn failed: ${result.error}`);
      this.emit("event", { type: "error", agent: agentId, error: result.error });
    }
    // Tasks the agent did not answer with reply: its final output is the answer, unless it handed parts of
    // the task to others and is waiting for them. Only for turns the hub started: a turn the user started
    // in the app is about something else.
    if (rt.hubTurn || rt.recovering) {
      const out = (result.output ?? "").trim();
      const cur = this.sessionOf(agentId);
      const opens = this.opensConversations(rt);
      for (const t of this.store.tasksTo(agentId, "working")) {
        if (opens && t.to_session && cur && t.to_session !== cur) continue; // another conversation's task
        if (this.store.children(t.id).some((c) => !FINISHED.includes(c.status))) continue;
        const text = out || this.tx.noAnswer(agentId, result.error);
        this.finish(t, result.error && !out ? "failed" : "done", text, true);
      }
    }
    this.setIdle(rt);
  }

  /**
   * Block until something is delivered to this agent, or the timeout passes.
   * Returns the delivery, or null on timeout. Works for any driver.
   */
  async wait(agentId: string, timeoutMs: number, signal?: AbortSignal, scope?: Scope): Promise<string | null> {
    return (await this.waitFor(agentId, timeoutMs, { signal, scope })).text;
  }

  /**
   * wait(), with what the caller may take (`scope`). `replace`: this wait takes over from the conversation's earlier
   * ones, which end with `replaced` (a Claude Code hook starts a new wait each time a turn ends; one is enough).
   */
  waitFor(agentId: string, timeoutMs: number, opts: { signal?: AbortSignal; scope?: Scope; replace?: boolean } = {}): Promise<WaitResult> {
    const { signal, scope } = opts;
    const rt = this.agent(agentId);
    if (opts.replace && scope?.session) {
      for (const w of [...rt.waiters]) {
        if (w.scope?.session !== scope.session || !w.scope.own) continue;
        rt.waiters.delete(w);
        w.resolve({ text: null, replaced: true });
      }
    }
    const now = this.takeInbox(agentId, Infinity, scope).text;
    if (now) return Promise.resolve({ text: now });
    if (signal?.aborted) return Promise.resolve({ text: null });
    return new Promise((resolve) => {
      const giveUp = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        // Only if still registered: a waiter that already received something must not be cancelled.
        if (!rt.waiters.delete(waiter)) return;
        if (!rt.waiters.size && rt.status === "listening") rt.status = "idle";
        this.emitAgent(rt);
        resolve({ text: null });
      };
      const waiter: Waiter = {
        scope,
        resolve: (r) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", giveUp);
          if (!rt.waiters.size && rt.status === "listening") rt.status = "idle";
          resolve(r);
        },
      };
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener("abort", giveUp);
      rt.waiters.add(waiter);
      if (!rt.driver.capabilities.pushes && rt.status === "idle") rt.status = "listening";
      this.emitAgent(rt);
    });
  }

  // ───────────────────────── housekeeping ─────────────────────────

  tick() {
    const now = this.now();
    for (const rt of this.agents.values()) {
      if (rt.status === "busy" && rt.busySince != null && !rt.staleNotified && now - rt.busySince > this.config.staleAfterMinutes * 60_000) {
        rt.staleNotified = true;
        const mins = Math.round((now - rt.busySince) / 60_000);
        this.opts.os.notify(`agentama: ${rt.id} may be stuck`, `Busy for ${mins} min with no turn end.`);
        this.emit("event", { type: "stale", agent: rt.id, minutes: mins });
      }
      if (rt.driver.capabilities.pushes || rt.config.driver === "human") continue;
      if (!this.hasPending(rt.id)) {
        rt.pendingSince = null;
        rt.pendingNotified = false;
        continue;
      }
      rt.pendingSince ??= now;
      if (!rt.pendingNotified && now - rt.pendingSince > this.config.pullNotifyAfterSeconds * 1000) {
        rt.pendingNotified = true;
        this.opts.os.notify(`agentama: ${rt.id} has something waiting`, `Tell ${rt.id} to check its agentama inbox.`);
        this.emit("event", { type: "pull_pending", agent: rt.id });
      }
    }
  }

  private emitAgent(rt: AgentRuntime) {
    this.emit("event", { type: "agent", agent: this.agentView(rt) });
  }

  private emitTask(t: Task) {
    this.emit("event", { type: "task", task: this.taskView(t) });
  }

  /** A task as the app shows it: with the project and branch each side works in. */
  taskView(t: Task) {
    return { ...t, from_place: placeOf(t.from_folder), to_place: placeOf(t.to_folder) };
  }

  /** Find out where the sender works, and — once delivered — where the assignee does. Best effort, in the background. */
  private fillFolders(id: number, sessionsOnly = false) {
    void (async () => {
      const t = this.store.task(id);
      if (!t) return;
      const from = t.from_folder ?? (await this.folderOf(t.from_agent, t.from_session, sessionsOnly));
      const delivered = t.delivered_at != null || t.to_session != null;
      const to = t.to_folder ?? (delivered ? await this.folderOf(t.to_agent, t.to_session, sessionsOnly) : null);
      if ((from ?? null) === t.from_folder && (to ?? null) === t.to_folder) return;
      this.store.setFolders(id, from ?? null, to ?? null);
      this.emitTask(this.store.task(id)!);
    })().catch((err: Error) => this.log(`folder of task #${id}: ${err.message}`));
  }

  /** The folder an agent's conversation works in: the app's record, what earlier tasks saw, or (pull agents) the calling session. */
  private async folderOf(agentId: string, session: string | null, sessionsOnly = false): Promise<string | null> {
    const rt = this.agents.get(agentId);
    if (!rt || agentId === HUMAN) return null;
    if (session) {
      const f =
        (await rt.driver.folderOf?.(session).catch(() => undefined)) ?? this.sessionFolders.get(session) ?? this.store.folderOfSession(session);
      if (f) return f;
    }
    if (rt.driver.capabilities.pushes || sessionsOnly) return null;
    const pull = this.opts.pullFolder ?? ((_id: string, app: string) => (app === "claude-code" ? recentClaudeCodeFolder() : undefined));
    return pull(agentId, appOf(rt.config)) ?? null;
  }

  agentView(rt: AgentRuntime) {
    return {
      id: rt.id,
      driver: rt.config.driver,
      app: appOf(rt.config),
      cwd: rt.config.cwd ?? null,
      pushes: rt.driver.capabilities.pushes,
      newConversations: this.opensConversations(rt),
      mcpSeenAt: rt.mcpSeenAt,
      status: rt.status,
      busySince: rt.busySince,
      attention: rt.attention,
      pending: this.hasPending(rt.id),
      session: this.sessionOf(rt.id),
    };
  }

  snapshot() {
    return {
      agents: [...this.agents.values()].map((rt) => this.agentView(rt)),
      tasks: this.store.listTasks().map((t) => this.taskView(t)),
    };
  }

  /** Open tasks an agent sent or has to do. */
  tasksOf(agentId: string): { mine: Task[]; sent: Task[] } {
    const open = this.store.listTasks(0);
    return { mine: open.filter((t) => t.to_agent === agentId), sent: open.filter((t) => t.from_agent === agentId) };
  }
}

/** How long an announced tool call waits for the call itself (the hook runs right before it). */
const CALL_MATCH_MS = 30_000;

/** Tool arguments as one string, keys sorted; `session` and empty values left out. */
function callKey(args: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (k !== "session" && x !== undefined && x !== null) out[k] = norm(x);
    }
    return out;
  };
  return JSON.stringify(norm(args ?? {}));
}

function short(s: string, n = 120): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
}

/** The app an agent lives in, for setup help. */
export function appOf(cfg: AgentConfig): string {
  if (cfg.app) return String(cfg.app);
  if (cfg.driver === "codex-desktop") return "codex";
  if (cfg.driver === "antigravity") return "antigravity";
  if (cfg.driver === "exec" && cfg.preset === "claude-code") return "claude-code";
  if (cfg.driver === "human") return "human";
  return "other";
}

/** An absolute folder that exists (~ allowed). */
function checkFolder(f: string): string {
  const p = f.trim().replace(/^~(?=$|\/)/, homedir());
  if (!isAbsolute(p)) throw new HubError(`folder must be an absolute path: ${f}`);
  if (!existsSync(p) || !statSync(p).isDirectory()) throw new HubError(`No such folder: ${p}`);
  return p;
}

export const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** Check an agent definition before it joins. */
export function validateAgent(id: string, cfg: AgentConfig, drivers: Record<string, unknown>) {
  if (!AGENT_ID_RE.test(id)) throw new HubError(`Invalid name "${id}": use letters, digits, - or _ (max 40)`);
  if (id === "all" || id === SYSTEM) throw new HubError(`"${id}" is reserved`);
  if (!cfg || typeof cfg.driver !== "string" || !drivers[cfg.driver]) throw new HubError(`Unknown driver "${cfg?.driver}"`);
  if (cfg.driver === "human") throw new HubError(`The "human" driver is reserved for the owner`);
  if ((cfg.driver === "codex-desktop" || cfg.driver === "antigravity") && !cfg.session) {
    throw new HubError(`${cfg.driver} needs a session (the ${cfg.driver === "antigravity" ? "conversation" : "thread"} to deliver into)`);
  }
}
