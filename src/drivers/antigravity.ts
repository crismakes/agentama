import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DriverContext, DriverFactory, NewConversation, TurnResult } from "./types.js";

/**
 * EXPERIMENTAL. Drives a conversation in the Antigravity desktop app (verified with Antigravity 2.38.0).
 *
 * - send: `agentapi send-message <conversation_id> <text>` — Antigravity's own agent-to-agent messaging. The
 *   conversation receives it as "Message from System" and starts a turn right away. (`--as-user` is reserved
 *   for Antigravity sidecars.) Antigravity's model distrusts unexplained system messages that ask for tool use,
 *   so the conversation must be told about agentama first (`agentama instructions <agent>`).
 * - completion: polls the running language server's Connect API (`GetAllCascadeTrajectories`): the
 *   conversation's status goes RUNNING → IDLE; `latestExecutorTerminationReason` / step status tell cancels apart.
 *   The final answer is the last non-empty planner response of the turn (`GetCascadeTrajectorySteps`).
 * - the server's address and CSRF token come from <app_data_dir>/daemon/hub_<port>.json (the one whose pid lives).
 *   The `agy` CLI runs its own language server (`agy --hub`) that writes the same kind of file and shares the
 *   conversations, but runs them apart from the desktop app: the desktop app's server is preferred.
 * - a turn waiting for the user to approve a tool call (e.g. an MCP tool) stays RUNNING, with a step in
 *   CORTEX_STEP_STATUS_WAITING carrying `requestedInteraction`: the driver notifies the human once per step.
 *
 * - new conversation: `agentapi new-conversation <text>` opens one and starts its turn (the text arrives as the
 *   conversation's first user message). It cannot attach a workspace folder, so the folder is named in the text.
 *   (The Connect API's StartCascade can attach one, but a conversation started that way ignored
 *   `send-message`, and posting as the user is reserved for Antigravity's own sidecars.) Verified 2026-12-07.
 *
 * Both agentapi and the Connect API are Antigravity internals and may change between versions.
 * Options: session (conversation id, required), app_data_dir (default ~/.gemini/antigravity),
 * agentapi (argv prefix, default <app_data_dir>/bin/agentapi), poll_ms (default 1500).
 */

export interface Snapshot {
  status: string;
  stepCount: number;
  reason?: string;
}

export interface Step {
  type?: string;
  status?: string;
  plannerResponse?: { response?: string; modifiedResponse?: string };
  requestedInteraction?: { permission?: { resource?: { action?: string; target?: string } } } & Record<string, unknown>;
}

/** The first step (index into `steps`) waiting for the user to approve something, and what it asks for. Pure. */
export function pendingApproval(steps: Step[]): { index: number; what: string } | undefined {
  const index = steps.findIndex((st) => st.status === "CORTEX_STEP_STATUS_WAITING" && st.requestedInteraction);
  if (index < 0) return undefined;
  const r = steps[index].requestedInteraction!;
  const res = r.permission?.resource;
  const what = res ? [res.action, res.target].filter(Boolean).join(" ") : Object.keys(r)[0] ?? "approval";
  return { index, what: what || "approval" };
}

export type TurnSignal = { kind: "started" } | { kind: "ended"; fromStep: number; reason?: string };

const IDLE = "CASCADE_RUN_STATUS_IDLE";
const RUNNING = new Set(["CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_BUSY", "CASCADE_RUN_STATUS_CANCELING"]);

/** Turns status snapshots of one conversation into turn signals. Pure. */
export class StatusTracker {
  private prev: Snapshot | null = null;
  private startStep = 0;

  /** A conversation that was just opened: whatever it shows next is its first turn. */
  static fresh(): StatusTracker {
    const t = new StatusTracker();
    t.prev = { status: IDLE, stepCount: 0 };
    return t;
  }

  observe(s: Snapshot): TurnSignal[] {
    const prev = this.prev;
    this.prev = s;
    const running = RUNNING.has(s.status);
    if (!prev) {
      if (!running) return [];
      this.startStep = Math.max(0, s.stepCount - 1);
      return [{ kind: "started" }];
    }
    const wasRunning = RUNNING.has(prev.status);
    if (!wasRunning && running) {
      this.startStep = prev.stepCount;
      return [{ kind: "started" }];
    }
    if (wasRunning && !running) return [{ kind: "ended", fromStep: this.startStep, reason: s.reason }];
    if (!wasRunning && !running && s.status === IDLE && s.stepCount > prev.stepCount) {
      // A whole turn happened between two polls.
      return [{ kind: "started" }, { kind: "ended", fromStep: prev.stepCount, reason: s.reason }];
    }
    return [];
  }
}

/** The turn's result from its steps (starting at the turn's first step). */
export function turnResult(steps: Step[], reason?: string): TurnResult {
  const planner = steps.filter((st) => st.type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE");
  const last = planner[planner.length - 1];
  const withText = [...planner].reverse().find((st) => (st.plannerResponse?.response ?? st.plannerResponse?.modifiedResponse ?? "").trim());
  const output = withText ? withText.plannerResponse!.response || withText.plannerResponse!.modifiedResponse : undefined;
  if (reason === "EXECUTOR_TERMINATION_REASON_USER_CANCELED" || last?.status === "CORTEX_STEP_STATUS_CANCELED") {
    return { output, error: "Antigravity turn canceled" };
  }
  if (reason === "EXECUTOR_TERMINATION_REASON_ERROR" || last?.status === "CORTEX_STEP_STATUS_ERROR") {
    return { output, error: "Antigravity turn ended with an error" };
  }
  return { output };
}

export interface AntigravityApi {
  snapshot(conversationId: string): Promise<Snapshot | undefined>;
  steps(conversationId: string, offset: number): Promise<Step[]>;
  send(conversationId: string, text: string): Promise<void>;
  /** Open a conversation whose first turn is `text`; returns its id. */
  newConversation(text: string, title: string): Promise<string>;
  /** The workspace folder of a conversation, if it has one. */
  folderOf(conversationId: string): Promise<string | undefined>;
  /** Top-level conversations with a turn running now, most recently changed first. */
  running?(): Promise<string[]>;
}

interface Server {
  address: string;
  token: string;
  /** The agy CLI's own server (`agy --hub`), used only while the desktop app's is not there. */
  cli: boolean;
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The running language server, from its discovery file. */
/** The command line of a process, or "" when it cannot be read. */
function processCommand(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
  } catch {
    return "";
  }
}

/** `agy --hub`: the CLI's own language server, not the desktop app's. */
const isAgyCli = (cmd: string) => /(^|\/)agy\s/.test(cmd) || /\s--hub(\s|=|$)/.test(cmd);

export function discoverServer(appDataDir: string, commandOf: (pid: number) => string = processCommand): Server | undefined {
  const dir = join(appDataDir, "daemon");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^hub_\d+\.json$/.test(n));
  } catch {
    return undefined;
  }
  const found = names
    .map((n) => {
      try {
        const p = join(dir, n);
        return { info: JSON.parse(readFileSync(p, "utf8")), mtime: statSync(p).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { info: any; mtime: number } => !!x && pidAlive(x.info.pid) && x.info.httpPort && x.info.csrfToken)
    .map((x) => ({ ...x, cli: isAgyCli(commandOf(x.info.pid)) }))
    .sort((a, b) => Number(a.cli) - Number(b.cli) || b.mtime - a.mtime)[0];
  return found ? { address: `127.0.0.1:${found.info.httpPort}`, token: String(found.info.csrfToken), cli: found.cli } : undefined;
}

/**
 * agentapi prints `{"response": …, "error": "…"}` and reports some errors with exit code 0. Its JSON is not
 * always valid (raw newlines in echoed text), so fall back to looking for the success key.
 */
export function agentapiError(code: number | null, stdout: string, stderr: string, key = "sendMessage"): string | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = undefined;
  }
  if (parsed?.error) return String(parsed.error);
  const ok = parsed ? !!parsed.response?.[key] : new RegExp(`"${key}"\\s*:`).test(stdout);
  if (code === 0 && ok) return undefined;
  return (stderr || stdout).trim().slice(-300) || `exit code ${code}`;
}

export type Rpc = ((method: string, body: unknown) => Promise<any>) & { server: (refresh?: boolean) => Server };

/** How often to look for the desktop app's server again while only the agy CLI's is there. */
const CLI_RECHECK_MS = 10_000;

/**
 * Calls the running language server's Connect API, re-discovering it once if Antigravity restarted. The agy CLI's
 * server keeps answering after the desktop app comes back, but it sees other turns (and not the desktop app's new
 * conversations), so while on it, look again for the desktop app's every few seconds.
 */
export function createRpc(
  appDataDir: string,
  opts: { commandOf?: (pid: number) => string; cliRecheckMs?: number } = {},
): Rpc {
  const recheckMs = opts.cliRecheckMs ?? CLI_RECHECK_MS;
  let server: Server | undefined;
  let foundAt = 0;
  const getServer = (refresh = false) => {
    if (server?.cli && Date.now() - foundAt >= recheckMs) refresh = true;
    if (refresh || !server) {
      server = discoverServer(appDataDir, opts.commandOf);
      foundAt = Date.now();
    }
    if (!server) throw new Error(`Antigravity is not running (no live discovery file in ${join(appDataDir, "daemon")})`);
    return server;
  };
  const rpc = async (method: string, body: unknown): Promise<any> => {
    for (const refresh of [false, true]) {
      const s = getServer(refresh);
      let res: Response;
      try {
        res = await fetch(`http://${s.address}/exa.language_server_pb.LanguageServerService/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-antigravity-csrf-token": s.token },
          body: JSON.stringify(body),
        });
      } catch (e) {
        if (!refresh) continue; // Antigravity restarted: new port and token
        throw e;
      }
      if ((res.status === 401 || res.status === 403) && !refresh) continue;
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${json.message ?? ""}`.trim());
      return json;
    }
  };
  return Object.assign(rpc, { server: getServer });
}

export interface ConversationInfo {
  id: string;
  title: string;
  workspace: string | null;
  updatedAt: number | null;
  status: string;
}

/** Conversations of the running Antigravity, newest first. */
export async function listConversations(appDataDir: string, rpc: Rpc = createRpc(appDataDir)): Promise<ConversationInfo[]> {
  const all = await rpc("GetAllCascadeTrajectories", {});
  return Object.entries<any>(all?.trajectorySummaries ?? {})
    .filter(([, s]) => !s.trajectoryMetadata?.parentConversationId)
    .map(([id, s]) => {
      const ws = s.trajectoryMetadata?.workspaceUris?.[0] ?? s.workspaces?.[0]?.workspaceFolderAbsoluteUri ?? null;
      const t = Date.parse(s.lastModifiedTime ?? "");
      return {
        id,
        title: String(s.summary ?? "") || id,
        workspace: ws ? decodeURIComponent(String(ws).replace(/^file:\/\//, "")) : null,
        updatedAt: Number.isNaN(t) ? null : t,
        status: String(s.status ?? ""),
      };
    })
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export function realApi(cfg: { appDataDir: string; agentapi: string[] }): AntigravityApi {
  const rpc = createRpc(cfg.appDataDir);
  const getServer = rpc.server;

  return {
    async snapshot(id) {
      const all = await rpc("GetAllCascadeTrajectories", {});
      const s = all?.trajectorySummaries?.[id];
      if (s) return { status: String(s.status ?? ""), stepCount: Number(s.stepCount ?? 0), reason: s.latestExecutorTerminationReason };
      // Not in the summary list (e.g. an old conversation): ask for it directly.
      const t = await rpc("GetCascadeTrajectory", { cascadeId: id });
      if (!t?.status) return undefined;
      return { status: String(t.status), stepCount: Number(t.numTotalSteps ?? t.trajectory?.steps?.length ?? 0) };
    },
    async steps(id, offset) {
      const r = await rpc("GetCascadeTrajectorySteps", { cascadeId: id, stepOffset: offset });
      return Array.isArray(r?.steps) ? r.steps : [];
    },
    async send(id, text) {
      await agentapi(["send-message", id, text], "sendMessage");
    },
    async newConversation(text, title) {
      const out = await agentapi(["new-conversation", `--title=${title}`, text], "newConversation");
      const id = (() => {
        try {
          return JSON.parse(out).response?.newConversation?.conversationId;
        } catch {
          return out.match(/"conversationId"\s*:\s*"([^"]+)"/)?.[1];
        }
      })();
      if (!id) throw new Error("agentapi new-conversation did not return a conversation id");
      return String(id);
    },
    async folderOf(id) {
      return (await listConversations(cfg.appDataDir, rpc)).find((c) => c.id === id)?.workspace ?? undefined;
    },
    async running() {
      return (await listConversations(cfg.appDataDir, rpc)).filter((c) => RUNNING.has(c.status)).map((c) => c.id);
    },
  };

  /** Run an agentapi subcommand against the running app; resolves with its stdout. */
  function agentapi(args: string[], key: string): Promise<string> {
    const s = getServer(true);
    const [cmd, ...pre] = cfg.agentapi;
    return new Promise<string>((resolve, reject) => {
      const p = spawn(cmd, [...pre, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: s.address, ANTIGRAVITY_CSRF_TOKEN: s.token },
      });
      let stdout = "";
      let stderr = "";
      p.stdout!.on("data", (d) => (stdout += d));
      p.stderr!.on("data", (d) => (stderr += d));
      p.on("error", reject);
      p.on("close", (code) => {
        const err = agentapiError(code, stdout, stderr, key);
        if (err) reject(new Error(`agentapi ${args[0]} failed: ${err}`));
        else resolve(stdout);
      });
    });
  }
}

export function createAntigravityDriver(ctx: DriverContext, api: AntigravityApi) {
  const pollMs = Number(ctx.config.poll_ms ?? 1500);
  let tracker = new StatusTracker();
  /** The conversation the tracker follows: the agent may move to another one. */
  let watching: string | undefined;
  let timer: NodeJS.Timeout | null = null;
  let polling = false;
  let lastError = "";
  let checkedSteps = -1;
  const asked = new Set<number>();

  const conversation = () => {
    const s = ctx.getSession();
    if (!s) throw new Error(`antigravity agent "${ctx.agentId}" needs "session" (the Antigravity conversation id)`);
    return s;
  };

  const poll = async () => {
    if (polling || !ctx.getSession()) return; // no conversation chosen yet: nothing to watch
    polling = true;
    try {
      const id = conversation();
      if (id !== watching) {
        watching = id;
        tracker = new StatusTracker();
        asked.clear();
        checkedSteps = -1;
      }
      const snap = await api.snapshot(id);
      if (!snap) throw new Error(`conversation ${id} not found`);
      if (id !== watching) return; // moved on while asking
      lastError = "";
      for (const sig of tracker.observe(snap)) {
        if (sig.kind === "started") {
          asked.clear();
          ctx.attention?.(null);
          ctx.turnStarted();
        }
        else {
          let result: TurnResult;
          try {
            result = turnResult(await api.steps(id, sig.fromStep), sig.reason);
          } catch (e) {
            result = { error: `could not read the turn: ${(e as Error).message}` };
          }
          ctx.turnCompleted(result);
        }
      }
      if (snap.status !== IDLE && snap.stepCount !== checkedSteps) {
        // A step waiting for approval does not change the step count, so look once per new step.
        checkedSteps = snap.stepCount;
        const from = Math.max(0, snap.stepCount - 3);
        const wait = pendingApproval(await api.steps(id, from));
        ctx.attention?.(wait ? `approve ${wait.what} in Antigravity` : null);
        if (wait && !asked.has(from + wait.index)) {
          asked.add(from + wait.index);
          ctx.log(`waiting for approval in Antigravity: ${wait.what}`);
          ctx.notify(`agentama: ${ctx.agentId} needs your approval`, `Antigravity is waiting for you to allow ${wait.what}. Approve it in the conversation to let the turn go on.`);
        }
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== lastError) ctx.log(`antigravity watch error: ${msg}`);
      lastError = msg;
    } finally {
      polling = false;
    }
  };

  return {
    capabilities: { pushes: true, detectsCompletion: true },
    poll,
    start() {
      timer = setInterval(() => void poll(), pollMs);
      timer.unref?.();
      void poll();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
    async send(text: string) {
      await api.send(conversation(), text);
      void poll(); // agentapi returns once the turn is running
    },
    folderOf: (id: string) => api.folderOf(id),
    async hasConversation(id: string) {
      return !!(await api.snapshot(id).catch(() => undefined));
    },
    async runningConversations() {
      return (await api.running?.()) ?? [];
    },
    async openConversation({ text, intro, folder, title }: NewConversation) {
      const where = folder
        ? `\n\nWork in ${folder}. It is not attached to this conversation as a workspace: use that path, and cd there for commands.`
        : "";
      const id = await api.newConversation(`${intro}${where}\n\n${text}`.trim(), title);
      ctx.log(`opened conversation ${id}`);
      tracker = StatusTracker.fresh();
      watching = id;
      asked.clear();
      checkedSteps = -1;
      ctx.setSession(id);
      void poll();
    },
  };
}

export const antigravity: DriverFactory = (ctx) => {
  const cfg = ctx.config;
  const appDataDir = String(cfg.app_data_dir ?? join(homedir(), ".gemini", "antigravity"));
  const bundled = ["/Applications/Antigravity.app/Contents/Resources/bin/language_server", "agentapi"];
  const wrapper = join(appDataDir, "bin", "agentapi");
  const agentapi = Array.isArray(cfg.agentapi)
    ? (cfg.agentapi as unknown[]).map(String)
    : typeof cfg.agentapi === "string"
      ? [cfg.agentapi]
      : existsSync(wrapper)
        ? [wrapper]
        : bundled;
  return createAntigravityDriver(ctx, realApi({ appDataDir, agentapi }));
};
