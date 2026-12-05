import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DriverContext, DriverFactory, TurnResult } from "./types.js";

/**
 * EXPERIMENTAL. Drives a conversation in the Antigravity desktop app (verified with Antigravity 2.38.0).
 *
 * - send: `agentapi send-message <conversation_id> <text>` — Antigravity's own agent-to-agent messaging. The
 *   conversation receives it as "Message from System" and starts a turn right away. (`--as-user` is reserved
 *   for Antigravity sidecars.) Antigravity's model distrusts unexplained system messages that ask for tool use,
 *   so the conversation must be told about agent-hub first (`ahub instructions <agent>`).
 * - completion: polls the running language server's Connect API (`GetAllCascadeTrajectories`): the
 *   conversation's status goes RUNNING → IDLE; `latestExecutorTerminationReason` / step status tell cancels apart.
 *   The final answer is the last non-empty planner response of the turn (`GetCascadeTrajectorySteps`).
 * - the server's address and CSRF token come from <app_data_dir>/daemon/hub_<port>.json (the one whose pid lives).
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
}

export type TurnSignal = { kind: "started" } | { kind: "ended"; fromStep: number; reason?: string };

const IDLE = "CASCADE_RUN_STATUS_IDLE";
const RUNNING = new Set(["CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_BUSY", "CASCADE_RUN_STATUS_CANCELING"]);

/** Turns status snapshots of one conversation into turn signals. Pure. */
export class StatusTracker {
  private prev: Snapshot | null = null;
  private startStep = 0;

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
}

interface Server {
  address: string;
  token: string;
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
export function discoverServer(appDataDir: string): Server | undefined {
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
    .sort((a, b) => b.mtime - a.mtime)[0];
  return found ? { address: `127.0.0.1:${found.info.httpPort}`, token: String(found.info.csrfToken) } : undefined;
}

/**
 * agentapi prints `{"response": …, "error": "…"}` and reports some errors with exit code 0. Its JSON is not
 * always valid (raw newlines in echoed text), so fall back to looking for the success key.
 */
export function agentapiError(code: number | null, stdout: string, stderr: string): string | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = undefined;
  }
  if (parsed?.error) return String(parsed.error);
  const ok = parsed ? !!parsed.response?.sendMessage : /"sendMessage"\s*:/.test(stdout);
  if (code === 0 && ok) return undefined;
  return (stderr || stdout).trim().slice(-300) || `exit code ${code}`;
}

export function realApi(cfg: { appDataDir: string; agentapi: string[] }): AntigravityApi {
  let server: Server | undefined;
  const getServer = (refresh = false) => {
    if (refresh || !server) server = discoverServer(cfg.appDataDir);
    if (!server) throw new Error(`Antigravity is not running (no live discovery file in ${join(cfg.appDataDir, "daemon")})`);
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
      const s = getServer(true);
      const [cmd, ...pre] = cfg.agentapi;
      await new Promise<void>((resolve, reject) => {
        const p = spawn(cmd, [...pre, "send-message", id, text], {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: s.address, ANTIGRAVITY_CSRF_TOKEN: s.token },
        });
        let stdout = "";
        let stderr = "";
        p.stdout!.on("data", (d) => (stdout += d));
        p.stderr!.on("data", (d) => (stderr += d));
        p.on("error", reject);
        p.on("close", (code) => {
          const err = agentapiError(code, stdout, stderr);
          if (err) reject(new Error(`agentapi send-message failed: ${err}`));
          else resolve();
        });
      });
    },
  };
}

export function createAntigravityDriver(ctx: DriverContext, api: AntigravityApi) {
  const pollMs = Number(ctx.config.poll_ms ?? 1500);
  const tracker = new StatusTracker();
  let timer: NodeJS.Timeout | null = null;
  let polling = false;
  let lastError = "";

  const conversation = () => {
    const s = ctx.getSession();
    if (!s) throw new Error(`antigravity agent "${ctx.agentId}" needs "session" (the Antigravity conversation id)`);
    return s;
  };

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const id = conversation();
      const snap = await api.snapshot(id);
      if (!snap) throw new Error(`conversation ${id} not found`);
      lastError = "";
      for (const sig of tracker.observe(snap)) {
        if (sig.kind === "started") ctx.turnStarted();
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
