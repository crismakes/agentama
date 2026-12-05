import { spawn } from "node:child_process";
import type { DriverContext, DriverFactory } from "./types.js";

/**
 * Runs a command once per turn and treats process exit as the end of the turn.
 * The message is passed on stdin, or substituted for {prompt} if that token appears in the command.
 *
 * Tokens: {prompt} {session} {hub_url} {agent} {mcp_url} {mcp_config}
 * Presets build the command for known CLIs; `args` are appended to a preset's command.
 */
type Preset = (ctx: DriverContext, session: string | undefined) => string[];

export const PRESETS: Record<string, Preset> = {
  // Claude Code headless. Resumes the configured session, or starts one and remembers its id.
  "claude-code": (_ctx, session) => [
    "claude",
    "-p",
    "--output-format",
    "json",
    "--mcp-config",
    "{mcp_config}",
    "--allowedTools",
    "mcp__agent-hub",
    ...(session ? ["--resume", session] : []),
  ],
};

export function expand(tokens: string[], vars: Record<string, string>): string[] {
  return tokens.map((t) => t.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)));
}

export const exec: DriverFactory = (ctx) => {
  const cfg = ctx.config;
  const timeoutMs = Number(cfg.timeout_minutes ?? 60) * 60_000;
  let child: ReturnType<typeof spawn> | null = null;

  return {
    capabilities: { pushes: true, detectsCompletion: true },

    async send(text) {
      const session = ctx.getSession();
      const mcpUrl = `${ctx.hubUrl}/mcp?agent=${encodeURIComponent(ctx.agentId)}`;
      const vars: Record<string, string> = {
        prompt: text,
        session: session ?? "",
        hub_url: ctx.hubUrl,
        agent: ctx.agentId,
        mcp_url: mcpUrl,
        mcp_config: JSON.stringify({ mcpServers: { "agent-hub": { type: "http", url: mcpUrl } } }),
      };
      let base: string[];
      if (cfg.command) base = (cfg.command as string[]).map(String);
      else if (cfg.preset && PRESETS[cfg.preset]) base = PRESETS[cfg.preset](ctx, session);
      else throw new Error(`exec driver needs "command" or a known "preset" (${Object.keys(PRESETS).join(", ")})`);
      const extra = Array.isArray(cfg.args) ? (cfg.args as unknown[]).map(String) : [];
      const argv = expand([...base, ...extra], vars);
      const viaStdin = !base.some((t) => t.includes("{prompt}"));

      ctx.log(`exec ${argv[0]} (${argv.length - 1} args)`);
      const p = spawn(argv[0], argv.slice(1), {
        cwd: cfg.cwd,
        env: { ...process.env, AGENT_HUB_URL: ctx.hubUrl, AGENT_HUB_AGENT: ctx.agentId },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child = p;
      let stdout = "";
      let stderr = "";
      p.stdout!.on("data", (d) => (stdout += d));
      p.stderr!.on("data", (d) => (stderr += d));
      p.stdin!.on("error", () => {});
      p.stdin!.end(viaStdin ? text : "");
      const timer = setTimeout(() => p.kill("SIGTERM"), timeoutMs);

      await new Promise<void>((resolve, reject) => {
        let started = false;
        p.on("spawn", () => {
          started = true;
          resolve();
        });
        p.on("error", (err) => {
          clearTimeout(timer);
          child = null;
          if (!started) reject(err);
          else ctx.turnCompleted({ error: err.message });
        });
        p.on("close", (code, signal) => {
          clearTimeout(timer);
          child = null;
          if (!started) return;
          let output = stdout.trim();
          // Claude Code --output-format json: {"type":"result","result":"...","session_id":"..."}
          try {
            const j = JSON.parse(output);
            if (j && typeof j === "object") {
              if (typeof j.session_id === "string") ctx.setSession(j.session_id);
              if (typeof j.result === "string") output = j.result;
            }
          } catch {
            /* plain text output */
          }
          const error = code === 0 ? undefined : `exited with ${signal ?? code}${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`;
          ctx.turnCompleted({ output: output.slice(-8000), error });
        });
      });
    },

    stop() {
      child?.kill("SIGTERM");
    },
  };
};
