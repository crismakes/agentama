import { EventEmitter } from "node:events";
import { HUMAN, type AgentConfig, type HubConfig } from "./config.js";
import type { Driver, DriverFactory, TurnResult } from "./drivers/types.js";
import type { OsAdapter } from "./os.js";
import type { Message, Mode, Round, Store, Thread } from "./store.js";

/** Author name used for messages the hub itself writes. */
export const SYSTEM = "hub";

export type AgentStatus = "idle" | "busy" | "listening" | "away";

interface Waiter {
  resolve: (text: string | null) => void;
}

interface AgentRuntime {
  id: string;
  config: AgentConfig;
  driver: Driver;
  status: AgentStatus;
  busySince: number | null;
  /** Set when the hub started the current turn: where to route a fallback reply. */
  lastWake: { thread: string; from: string } | null;
  postedThisTurn: boolean;
  staleNotified: boolean;
  pendingSince: number | null;
  pendingNotified: boolean;
  waiters: Set<Waiter>;
}

export interface PostInput {
  author: string;
  thread?: string;
  title?: string;
  text: string;
  mention?: string[];
  mode?: Mode;
  urgent?: boolean;
  /** For mode=parallel: close the round after this many minutes even if some agents have not submitted. */
  deadlineMinutes?: number;
}

export interface PostResult {
  message: Message;
  thread: Thread;
  round?: Round;
  woke: string[];
}

export interface HubOptions {
  drivers: Record<string, DriverFactory>;
  os: OsAdapter;
  hubUrl: string;
  now?: () => number;
  log?: (msg: string) => void;
  /** Per-message character cap in digests. */
  maxMessageChars?: number;
  /** Total character cap per digest. */
  maxDigestChars?: number;
}

export class HubError extends Error {}

const MENTION_RE = /(^|[\s(（,，:：])@([A-Za-z0-9_-]+)/g;

export class Hub extends EventEmitter {
  readonly agents = new Map<string, AgentRuntime>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private dispatchScheduled = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly maxMessageChars: number;
  private readonly maxDigestChars: number;

  constructor(
    readonly config: HubConfig,
    readonly store: Store,
    private readonly opts: HubOptions,
  ) {
    super();
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.maxMessageChars = opts.maxMessageChars ?? 2000;
    this.maxDigestChars = opts.maxDigestChars ?? 12000;
    for (const [id, cfg] of Object.entries(config.agents)) {
      const factory = opts.drivers[cfg.driver];
      if (!factory) throw new HubError(`Agent "${id}" uses unknown driver "${cfg.driver}". Known: ${Object.keys(opts.drivers).join(", ")}`);
      const rt: AgentRuntime = {
        id,
        config: cfg,
        driver: undefined as unknown as Driver,
        status: "idle",
        busySince: null,
        lastWake: null,
        postedThisTurn: false,
        staleNotified: false,
        pendingSince: null,
        pendingNotified: false,
        waiters: new Set(),
      };
      rt.driver = factory({
        agentId: id,
        config: cfg,
        hubUrl: opts.hubUrl,
        getSession: () => this.store.session(id) ?? cfg.session,
        setSession: (s) => this.store.setSession(id, s),
        turnStarted: () => this.turnStarted(id),
        turnCompleted: (r) => this.turnCompleted(id, r),
        notify: (t, b) => this.opts.os.notify(t, b),
        copy: (t) => this.opts.os.copy(t),
        log: (m) => this.log(`[${id}] ${m}`),
      });
      if (!rt.driver.capabilities.pushes && cfg.driver !== "human") rt.status = "away";
      this.agents.set(id, rt);
    }
  }

  start(tickMs = 5000) {
    for (const rt of this.agents.values()) rt.driver.start?.();
    this.timer = setInterval(() => this.tick(), tickMs);
    this.timer.unref?.();
    this.scheduleDispatch();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    for (const rt of this.agents.values()) {
      for (const w of rt.waiters) w.resolve(null);
      rt.waiters.clear();
      await rt.driver.stop?.();
    }
  }

  // ───────────────────────── posting ─────────────────────────

  private agent(id: string): AgentRuntime {
    const rt = this.agents.get(id);
    if (!rt) throw new HubError(`Unknown agent "${id}". Known agents: ${[...this.agents.keys()].join(", ")}`);
    return rt;
  }

  /** Expand @all / groups / agent ids into a set of agent ids. */
  resolveMentions(names: string[], author: string): string[] {
    const out = new Set<string>();
    for (let n of names) {
      n = n.replace(/^@/, "").trim();
      if (!n) continue;
      if (n === "all") {
        for (const id of this.agents.keys()) if (id !== HUMAN) out.add(id);
      } else if (this.config.groups[n]) {
        for (const id of this.config.groups[n]) out.add(id);
      } else if (this.agents.has(n)) {
        out.add(n);
      } else {
        throw new HubError(
          `Unknown mention "@${n}". Valid: @all, ${[...Object.keys(this.config.groups), ...this.agents.keys()].map((x) => "@" + x).join(", ")}`,
        );
      }
    }
    out.delete(author);
    return [...out];
  }

  private textMentions(text: string): string[] {
    const names: string[] = [];
    for (const m of text.matchAll(MENTION_RE)) {
      const n = m[2];
      if (n === "all" || this.agents.has(n) || this.config.groups[n]) names.push(n);
    }
    return names;
  }

  post(input: PostInput): PostResult {
    const { author } = input;
    const isSystem = author === SYSTEM;
    if (!isSystem) this.agent(author);
    const text = (input.text ?? "").trim();
    if (!text) throw new HubError("text is required");
    const mode: Mode = input.mode ?? "normal";
    if (!["normal", "notify", "parallel"].includes(mode)) throw new HubError(`Invalid mode "${mode}"`);

    // Agents address each other only through `mention`: an @name inside prose ("ask @review when done")
    // must not wake anyone. The human's typed @names do count.
    const fromText = author === HUMAN ? this.textMentions(text) : [];
    let mentions = this.resolveMentions([...(input.mention ?? []), ...fromText], author);
    const lead = this.config.lead;
    if (lead && author !== lead && !isSystem && /^\s*CONCLUSION\s*[:：]/i.test(text) && !mentions.includes(lead)) {
      mentions.push(lead);
    }
    if (mode === "parallel" && mentions.length === 0) throw new HubError("mode=parallel needs at least one @mention");
    if (mode === "parallel" && mentions.includes(HUMAN)) mentions = mentions.filter((m) => m !== HUMAN);

    const now = this.now();
    const result = this.store.transaction(() => {
      let thread: Thread;
      if (input.thread) {
        const t = this.store.getThread(input.thread);
        if (!t) throw new HubError(`Unknown thread "${input.thread}"`);
        thread = t;
      } else {
        const title = (input.title ?? text.split("\n")[0]).slice(0, 80);
        thread = this.store.createThread(title, author, now);
      }

      let round: Round | undefined;
      if (mode === "parallel") {
        const deadline = input.deadlineMinutes ? now + input.deadlineMinutes * 60_000 : null;
        round = this.store.createRound(thread.id, author, mentions, deadline, now);
      }

      const message = this.store.insertMessage({
        thread_id: thread.id,
        author,
        text,
        mentions,
        mode,
        urgent: !!input.urgent,
        kind: isSystem ? "system" : "message",
        round_id: round?.id ?? null,
        created_at: now,
      });
      if (!isSystem) this.store.addParticipant(thread.id, author);
      for (const m of mentions) this.store.addParticipant(thread.id, m);
      return { thread, round, message };
    });

    const woke = this.afterMessage(result.message, result.thread);
    this.emit("event", { type: "message", message: result.message });
    if (result.round) this.emit("event", { type: "round", round: result.round });
    return { ...result, thread: this.store.getThread(result.thread.id)!, woke };
  }

  /** Turn accounting, wake marking and "a manual agent replied" detection. Returns agents marked for wake. */
  private afterMessage(message: Message, thread: Thread): string[] {
    const author = message.author;
    // Turn limit: agent-authored messages since the human last spoke in this thread.
    let limitHit = thread.limit_hit;
    if (author === HUMAN) {
      this.store.setThreadTurns(thread.id, 0, false);
      limitHit = false;
    } else if (author !== SYSTEM) {
      const turns = thread.agent_turns + 1;
      const hit = turns > this.config.maxAgentTurns;
      this.store.setThreadTurns(thread.id, turns, hit || thread.limit_hit);
      if (hit && !thread.limit_hit) {
        limitHit = true;
        queueMicrotask(() =>
          this.post({
            author: SYSTEM,
            thread: thread.id,
            text:
              `Turn limit reached: agents have posted ${turns} messages in this thread since @human last spoke. ` +
              `Agents will not be woken here until @human replies.`,
            mention: [HUMAN],
          }),
        );
      }
    }

    const woke: string[] = [];
    if (message.mode !== "notify" || message.urgent) {
      for (const m of message.mentions) {
        if (limitHit && m !== HUMAN && author !== HUMAN) continue;
        this.markPending(m);
        woke.push(m);
      }
    }

    const rt = this.agents.get(author);
    if (rt) {
      rt.postedThisTurn = true;
      // Agents whose driver cannot tell when a turn ends: a reply ends the turn.
      if (!rt.driver.capabilities.detectsCompletion && rt.status === "busy") this.setIdle(rt);
    }
    this.scheduleDispatch();
    return woke;
  }

  /** Submit an answer to an open parallel round. Hidden from others until the round closes. */
  submit(author: string, threadId: string, text: string): { message: Message; round: Round; closed: boolean } {
    this.agent(author);
    if (!text?.trim()) throw new HubError("text is required");
    const round = this.store
      .openRounds(threadId)
      .find((r) => r.targets.includes(author) && !this.store.roundSubmissions(r.id).some((m) => m.author === author));
    if (!round) throw new HubError(`No open parallel round in ${threadId} is waiting for a submission from "${author}"`);
    const message = this.store.insertMessage({
      thread_id: threadId,
      author,
      text: text.trim(),
      mentions: [],
      mode: "normal",
      urgent: false,
      kind: "submission",
      round_id: round.id,
      created_at: this.now(),
    });
    const rt = this.agent(author);
    rt.postedThisTurn = true;
    if (!rt.driver.capabilities.detectsCompletion && rt.status === "busy") this.setIdle(rt);
    this.emit("event", { type: "submission", message: { ...message, text: "(hidden until the round closes)" } });
    const submitted = new Set(this.store.roundSubmissions(round.id).map((m) => m.author));
    const closed = round.targets.every((t) => submitted.has(t));
    if (closed) this.closeRound(round, "all submitted");
    this.scheduleDispatch();
    return { message, round: this.store.getRound(round.id)!, closed };
  }

  private closeRound(round: Round, reason: string) {
    this.store.closeRound(round.id, this.now());
    const subs = this.store.roundSubmissions(round.id);
    const missing = round.targets.filter((t) => !subs.some((s) => s.author === t));
    const parts = [
      `Parallel round ${round.id} closed (${reason}): ${subs.length}/${round.targets.length} submitted` +
        (missing.length ? `, missing: ${missing.join(", ")}` : "") +
        ".",
      ...subs.map((s) => `── ${s.author} ──\n${s.text}`),
    ];
    this.post({ author: SYSTEM, thread: round.thread_id, text: parts.join("\n\n"), mention: [round.created_by] });
    this.emit("event", { type: "round", round: this.store.getRound(round.id) });
  }

  // ───────────────────────── reading ─────────────────────────

  visibleTo(m: Message, viewer: string): boolean {
    if (m.kind !== "submission") return true;
    if (m.author === viewer) return true;
    return this.store.getRound(m.round_id!)?.status === "closed";
  }

  unread(agentId: string): Message[] {
    const out: Message[] = [];
    for (const t of this.store.threadsOf(agentId)) {
      const c = this.store.cursor(agentId, t);
      for (const m of this.store.messages(t, c)) if (m.author !== agentId && this.visibleTo(m, agentId)) out.push(m);
    }
    return out.sort((a, b) => a.id - b.id);
  }

  /** Visible history of a thread. Advances the reader's cursor. */
  read(agentId: string, threadId: string, limit = 50): { thread: Thread; messages: Message[] } {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new HubError(`Unknown thread "${threadId}"`);
    const messages = this.store.lastMessages(threadId, Math.min(Math.max(limit, 1), 500)).filter((m) => this.visibleTo(m, agentId));
    if (messages.length && this.agents.has(agentId)) this.store.setCursor(agentId, threadId, messages[messages.length - 1].id);
    return { thread, messages };
  }

  /** Unread messages formatted for delivery, and mark them read. Empty string when nothing is unread. */
  takeInbox(agentId: string): string {
    return this.takeInboxMessages(agentId).text;
  }

  private takeInboxMessages(agentId: string): { text: string; msgs: Message[] } {
    const msgs = this.unread(agentId);
    this.store.setPendingWake(agentId, false);
    const rt = this.agents.get(agentId);
    if (rt) {
      rt.pendingSince = null;
      rt.pendingNotified = false;
    }
    if (!msgs.length) return { text: "", msgs };
    for (const m of msgs) this.store.setCursor(agentId, m.thread_id, m.id);
    return { text: this.formatDigest(agentId, msgs), msgs };
  }

  formatDigest(agentId: string, msgs: Message[]): string {
    const rt = this.agents.get(agentId);
    const head =
      `[agent-hub] You are "${agentId}"${rt?.config.role ? ` (${rt.config.role})` : ""}. ` +
      `${msgs.length} new message${msgs.length === 1 ? "" : "s"}:`;
    const blocks: string[] = [];
    let total = 0;
    let omitted = 0;
    // Newest first when budgeting, then restore chronological order.
    const byThread = new Map<string, string[]>();
    for (const m of [...msgs].reverse()) {
      let body = m.text;
      if (body.length > this.maxMessageChars) body = body.slice(0, this.maxMessageChars) + ` … [truncated; read thread ${m.thread_id} for the rest]`;
      const to = m.mentions.length ? ` → ${m.mentions.map((x) => (x === agentId ? "@you" : "@" + x)).join(" ")}` : "";
      const tag = m.mode === "parallel" ? " [PARALLEL TASK: answer with submit()]" : m.mode === "notify" ? " [FYI]" : "";
      const line = `#${m.id} ${m.author}${to}${tag}${m.urgent ? " [URGENT]" : ""}:\n${body}`;
      if (total + line.length > this.maxDigestChars && total > 0) {
        omitted++;
        continue;
      }
      total += line.length;
      const arr = byThread.get(m.thread_id) ?? [];
      arr.unshift(line);
      byThread.set(m.thread_id, arr);
    }
    const threadOrder = [...new Set(msgs.map((m) => m.thread_id))];
    for (const t of threadOrder) {
      const lines = byThread.get(t);
      if (!lines) continue;
      const th = this.store.getThread(t);
      blocks.push(`── thread ${t}: ${th?.title ?? ""} ──\n${lines.join("\n\n")}`);
    }
    const foot = [
      omitted ? `(${omitted} older message${omitted === 1 ? "" : "s"} omitted; use the read tool)` : "",
      `Reply with the agent-hub tools: post(thread, text, mention) to answer, submit(thread, text) for a PARALLEL TASK, read(thread) for history. ` +
        `Wake a teammate only by listing it in mention=[...] (an @name inside the text wakes nobody); mention only who must act next. ` +
        `If no reply is needed, just end your turn.`,
    ].filter(Boolean);
    return [head, ...blocks, ...foot].join("\n\n");
  }

  // ───────────────────────── waking ─────────────────────────

  private markPending(agentId: string) {
    const rt = this.agents.get(agentId);
    if (!rt) return;
    this.store.setPendingWake(agentId, true);
    if (rt.pendingSince == null) rt.pendingSince = this.now();
  }

  scheduleDispatch() {
    if (this.dispatchScheduled) return;
    this.dispatchScheduled = true;
    setImmediate(() => {
      this.dispatchScheduled = false;
      this.dispatch();
    });
  }

  private dispatch() {
    for (const rt of this.agents.values()) {
      if (!this.store.pendingWake(rt.id)) continue;

      // An agent blocked in wait() gets the messages directly, whatever its driver.
      const waiter = rt.waiters.values().next().value as Waiter | undefined;
      if (waiter) {
        rt.waiters.delete(waiter);
        if (!rt.waiters.size && !rt.driver.capabilities.pushes && rt.config.driver !== "human") rt.status = "away";
        const text = this.takeInbox(rt.id);
        waiter.resolve(text || null);
        this.emitAgent(rt);
        continue;
      }

      if (rt.config.driver === "human") {
        const msgs = this.unread(rt.id);
        this.store.setPendingWake(rt.id, false);
        rt.pendingSince = null;
        const last = msgs[msgs.length - 1];
        if (last) {
          this.opts.os.notify(`agent-hub: ${last.author} needs you`, `[${last.thread_id}] ${last.text}`);
          this.emit("event", { type: "human_attention", message: last });
        }
        continue;
      }

      if (!rt.driver.capabilities.pushes) continue; // pull agents: tick() nudges the human if nobody picks it up
      if (rt.status === "busy") continue; // delivered when the current turn ends

      const { text, msgs } = this.takeInboxMessages(rt.id);
      if (!text) continue;
      const src = [...msgs].reverse().find((m) => m.mentions.includes(rt.id)) ?? msgs[msgs.length - 1];
      rt.status = "busy";
      rt.busySince = this.now();
      rt.postedThisTurn = false;
      rt.staleNotified = false;
      rt.lastWake = { thread: src.thread_id, from: src.author };
      this.emitAgent(rt);
      this.log(`wake ${rt.id} via ${rt.config.driver}`);
      rt.driver.send(text).catch((err: Error) => {
        this.log(`[${rt.id}] send failed: ${err.message}`);
        this.opts.os.notify(`agent-hub: could not reach ${rt.id}`, err.message);
        this.emit("event", { type: "error", agent: rt.id, error: err.message });
        if (rt.status === "busy") this.setIdle(rt);
      });
    }
  }

  private setIdle(rt: AgentRuntime) {
    rt.status = rt.driver.capabilities.pushes || rt.config.driver === "human" ? "idle" : rt.waiters.size ? "listening" : "away";
    rt.busySince = null;
    rt.lastWake = null;
    rt.postedThisTurn = false;
    rt.staleNotified = false;
    this.emitAgent(rt);
    this.scheduleDispatch();
  }

  turnStarted(agentId: string) {
    const rt = this.agent(agentId);
    if (rt.status === "busy") return;
    rt.status = "busy";
    rt.busySince = this.now();
    rt.postedThisTurn = false;
    rt.lastWake = null;
    rt.staleNotified = false;
    this.emitAgent(rt);
  }

  turnCompleted(agentId: string, result: TurnResult = {}) {
    const rt = this.agent(agentId);
    const wake = rt.lastWake;
    if (result.error) {
      this.log(`[${agentId}] turn failed: ${result.error}`);
      this.emit("event", { type: "error", agent: agentId, error: result.error });
    }
    // Fallback: the agent was woken by the hub but never posted. Relay its final output so the conversation does not stall.
    if (wake && !rt.postedThisTurn) {
      const out = (result.output ?? "").trim();
      const text = out
        ? out.length > 4000
          ? out.slice(0, 4000) + " … [truncated]"
          : out
        : `(${agentId} finished its turn without replying${result.error ? `: ${result.error}` : ""}.)`;
      const to = wake.from === SYSTEM ? this.config.lead ?? HUMAN : wake.from;
      // notify (default): record it, wake nobody — the agent may have decided no reply was needed.
      // wake: for agents that cannot use the MCP tools, their output IS the reply.
      const relay = String(rt.config.relay_output ?? "notify");
      if (relay === "off") {
        this.setIdle(rt);
        return;
      }
      try {
        const msg = this.store.insertMessage({
          thread_id: wake.thread,
          author: agentId,
          text,
          mentions: to && to !== agentId ? [to] : [],
          mode: relay === "wake" ? "normal" : "notify",
          urgent: false,
          kind: "auto",
          round_id: null,
          created_at: this.now(),
        });
        const thread = this.store.getThread(wake.thread)!;
        this.afterMessage(msg, thread);
        this.emit("event", { type: "message", message: msg });
      } catch (e) {
        this.log(`fallback reply failed: ${(e as Error).message}`);
      }
    }
    this.setIdle(rt);
  }

  /** Mark an agent's turn as finished by hand (for drivers that cannot detect it). */
  markDone(agentId: string) {
    this.turnCompleted(agentId);
  }

  /**
   * Block until this agent has something to act on, or the timeout passes.
   * Returns the digest, or null on timeout. Works for any driver.
   */
  wait(agentId: string, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
    const rt = this.agent(agentId);
    if (this.store.pendingWake(agentId)) {
      const text = this.takeInbox(agentId);
      if (text) return Promise.resolve(text);
    }
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const giveUp = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        // Only if still registered: a waiter that already received messages must not be cancelled.
        if (!rt.waiters.delete(waiter)) return;
        if (!rt.waiters.size && rt.status === "listening") rt.status = "away";
        this.emitAgent(rt);
        resolve(null);
      };
      const waiter: Waiter = {
        resolve: (t) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", giveUp);
          resolve(t);
        },
      };
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener("abort", giveUp);
      rt.waiters.add(waiter);
      if (rt.status === "away") rt.status = "listening";
      this.emitAgent(rt);
    });
  }

  // ───────────────────────── housekeeping ─────────────────────────

  tick() {
    const now = this.now();
    for (const r of this.store.openRounds()) {
      if (r.deadline != null && now >= r.deadline) this.closeRound(r, "deadline passed");
    }
    for (const rt of this.agents.values()) {
      if (rt.status === "busy" && rt.busySince != null && !rt.staleNotified && now - rt.busySince > this.config.staleAfterMinutes * 60_000) {
        rt.staleNotified = true;
        const mins = Math.round((now - rt.busySince) / 60_000);
        this.opts.os.notify(`agent-hub: ${rt.id} may be stuck`, `Busy for ${mins} min with no turn end.`);
        this.emit("event", { type: "stale", agent: rt.id, minutes: mins });
      }
      if (
        !rt.driver.capabilities.pushes &&
        rt.config.driver !== "human" &&
        rt.pendingSince != null &&
        !rt.pendingNotified &&
        now - rt.pendingSince > this.config.pullNotifyAfterSeconds * 1000 &&
        this.store.pendingWake(rt.id)
      ) {
        rt.pendingNotified = true;
        this.opts.os.notify(`agent-hub: ${rt.id} has unread messages`, `Tell ${rt.id} to check its agent-hub inbox.`);
        this.emit("event", { type: "pull_pending", agent: rt.id });
      }
    }
  }

  private emitAgent(rt: AgentRuntime) {
    this.emit("event", { type: "agent", agent: this.agentView(rt) });
  }

  agentView(rt: AgentRuntime) {
    return {
      id: rt.id,
      role: rt.config.role ?? null,
      driver: rt.config.driver,
      status: rt.status,
      busySince: rt.busySince,
      pendingWake: this.store.pendingWake(rt.id),
      session: this.store.session(rt.id) ?? rt.config.session ?? null,
    };
  }

  snapshot() {
    return {
      lead: this.config.lead ?? null,
      agents: [...this.agents.values()].map((rt) => this.agentView(rt)),
      groups: this.config.groups,
      threads: this.store.listThreads().map((t) => ({
        ...t,
        participants: this.store.participants(t.id),
        messages: this.store.messageCount(t.id),
        openRounds: this.store.openRounds(t.id).map((r) => ({
          id: r.id,
          targets: r.targets,
          submitted: this.store.roundSubmissions(r.id).map((m) => m.author),
          deadline: r.deadline,
        })),
      })),
    };
  }

  listThreadsFor(agentId: string) {
    const mine = new Set(this.store.threadsOf(agentId));
    return this.store.listThreads().map((t) => ({
      id: t.id,
      title: t.title,
      mine: mine.has(t.id),
      unread: mine.has(t.id)
        ? this.store.messages(t.id, this.store.cursor(agentId, t.id)).filter((m) => m.author !== agentId && this.visibleTo(m, agentId)).length
        : 0,
      openRound: this.store.openRounds(t.id).some((r) => r.targets.includes(agentId)),
    }));
  }
}
