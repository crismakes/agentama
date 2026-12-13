import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Hub } from "./hub.js";

/**
 * Claude Code hooks: how answers reach the Claude Code session that sent the task, although nothing can deliver
 * into a Claude Code conversation from outside (verified 2026-12-13, Claude Code 2.1.345, desktop app):
 * - PreToolUse on agentama's tools tells agentama which session is about to call which tool with which arguments:
 *   MCP requests do not say which session they come from. It leaves the call as it is: in auto mode, a hook that
 *   changes a call's input makes Claude Code refuse it once and ask the model to send it again (seen 2026-12-13).
 * - Stop: when a turn ends with an answer waiting for that session, the stop is blocked with the answer as the
 *   reason, and the session goes on with it.
 * - Stop with `asyncRewake`: a background wait for the session's answers; exit code 2 wakes the idle session with
 *   the answer (stderr).
 * Hooks are read when a session starts; Claude Code reads them from ~/.claude/settings.json (the desktop app did
 * not read a worktree's .claude/settings.local.json). The hook is a small shell script around curl, so an idle
 * session costs a sleeping curl, not a node process; what to do is decided here, in agentama's service.
 */

export const HOOK_EVENTS = ["pre-tool", "stop", "wait"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];
export const isHookEvent = (s: string): s is HookEvent => (HOOK_EVENTS as readonly string[]).includes(s);

/** How long one background wait may run. No limit is documented; when it ends, the next turn end starts another. */
export const WAIT_HOOK_SECONDS = 86_400;
/** How long agentama's service holds one wait request; the script asks again. */
export const WAIT_POLL_SECONDS = 240;

/** What Claude Code passes a hook on stdin (the fields agentama uses). */
export interface HookInput {
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  stop_hook_active?: boolean;
}

/** PreToolUse on agentama's tools: announce the call, so agentama knows which session it comes from. Prints nothing. */
export function preToolUse(hub: Hub, agent: string, input: HookInput): null {
  const session = input.session_id;
  const tool = input.tool_name?.match(/^mcp__agentama__(.+)$/)?.[1];
  if (!session || !tool) return null;
  hub.noteSession(agent, session, input.cwd);
  hub.noteCall(agent, tool, input.tool_input ?? {}, session);
  return null;
}

/** Stop: hand the session what is waiting for it, so it goes on with it instead of stopping. */
export function stop(hub: Hub, agent: string, input: HookInput): object | null {
  const session = input.session_id;
  if (!session) return null;
  hub.noteSession(agent, session, input.cwd);
  // The session goes on because a Stop hook said so. Claude Code limits how often that may happen in a row: what
  // arrives now goes to the background wait instead, which wakes the session once this turn ends.
  if (input.stop_hook_active) return null;
  const { text } = hub.takeInbox(agent, Infinity, { session, own: true });
  return text ? { decision: "block", reason: text } : null;
}

/** The hook script: posts the hook's input to agentama's service and passes its answer on. */
export const HOOK_SCRIPT = `#!/bin/bash
# agentama's hook for Claude Code. Written by agentama; Disconnect removes it.
# Usage: claude-code-hook.sh pre-tool|stop|wait <agentama URL> <agent>
ev="$1"; url="$2"; agent="$3"
input="$(cat)"
post() {
  curl -sS --max-time "$1" -H 'content-type: application/json' --data-binary "$input" -w '\\n%{http_code}' \\
    "$url/api/hooks/claude-code/$ev?agent=$agent" 2>/dev/null
}
case "$ev" in
  pre-tool|stop)
    out="$(post 10)" || exit 0
    code="\${out##*$'\\n'}"
    [ "$code" = 200 ] && printf '%s' "\${out%$'\\n'*}"
    exit 0 ;;
  wait)
    while :; do
      if ! out="$(post ${WAIT_POLL_SECONDS + 60})"; then sleep 10; continue; fi # agentama is not running: try again later
      code="\${out##*$'\\n'}"
      case "$code" in
        200) printf '%s\\n' "\${out%$'\\n'*}" >&2; exit 2 ;; # wakes the session with the answer
        204) ;; # nothing yet
        *) exit 0 ;; # a newer wait of this session took over, or agentama said no
      esac
    done ;;
esac
exit 0
`;

/** Our entries in the settings file: hooks whose command runs agentama's hook script. */
const SCRIPT_NAME = "claude-code-hook.sh";
export const hookScriptPath = (agentamaDir: string) => join(agentamaDir, SCRIPT_NAME);
const isOurs = (h: any) => typeof h?.command === "string" && h.command.includes(SCRIPT_NAME);

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const command = (script: string, ev: HookEvent, url: string, agent: string) => `/bin/bash ${q(script)} ${ev} ${q(url)} ${q(agent)}`;

/** agentama's hooks, as they go into Claude Code's settings. */
export function claudeHooks(script: string, url: string, agent: string) {
  return {
    PreToolUse: [{ matcher: "mcp__agentama__.*", hooks: [{ type: "command", command: command(script, "pre-tool", url, agent), timeout: 15 }] }],
    Stop: [
      {
        hooks: [
          { type: "command", command: command(script, "stop", url, agent), timeout: 15 },
          { type: "command", command: command(script, "wait", url, agent), asyncRewake: true, timeout: WAIT_HOOK_SECONDS },
        ],
      },
    ],
  };
}

function readSettings(file: string): Record<string, any> {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try {
    const d = JSON.parse(text);
    if (d && typeof d === "object" && !Array.isArray(d)) return d;
  } catch {
    /* below */
  }
  throw new Error(`${file} is not valid JSON; agentama leaves it alone. Fix it, then connect Claude Code again.`);
}

/** The settings with agentama's hooks taken out; empty groups and events go too. */
function withoutOurs(settings: Record<string, any>): Record<string, any> {
  const out = { ...settings };
  if (!out.hooks || typeof out.hooks !== "object") return out;
  const hooks: Record<string, any> = {};
  for (const [event, groups] of Object.entries(out.hooks)) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = groups
      .map((g: any) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h: any) => !isOurs(h)) } : g))
      .filter((g: any) => !(g && Array.isArray(g.hooks) && !g.hooks.length));
    if (kept.length) hooks[event] = kept;
  }
  if (Object.keys(hooks).length) out.hooks = hooks;
  else delete out.hooks;
  return out;
}

function writeSettings(file: string, before: Record<string, any>, after: Record<string, any>): boolean {
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(after, null, 2) + "\n");
  return true;
}

/**
 * Put agentama's hooks into Claude Code's settings (`settingsFile`, ~/.claude/settings.json) and its hook script at
 * `script`. The user's own settings and hooks stay as they are. Returns whether anything changed.
 */
export function writeClaudeHooks(settingsFile: string, script: string, url: string, agent: string): boolean {
  let changed = false;
  if (!existsSync(script) || readFileSync(script, "utf8") !== HOOK_SCRIPT) {
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, HOOK_SCRIPT);
    changed = true;
  }
  chmodSync(script, 0o755);
  const before = readSettings(settingsFile);
  const after = withoutOurs(before);
  const ours = claudeHooks(script, url, agent);
  const hooks: Record<string, any[]> = { ...(after.hooks ?? {}) };
  for (const [event, groups] of Object.entries(ours)) hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), ...groups];
  after.hooks = hooks;
  return writeSettings(settingsFile, before, after) || changed;
}

/** Take agentama's hooks out of Claude Code's settings and remove its hook script. */
export function removeClaudeHooks(settingsFile: string, script: string) {
  rmSync(script, { force: true });
  if (!existsSync(settingsFile)) return;
  let before: Record<string, any>;
  try {
    before = readSettings(settingsFile);
  } catch {
    return; // not ours to repair
  }
  writeSettings(settingsFile, before, withoutOurs(before));
}

/** Claude Code has agentama's hooks for this agent and URL, and the script is the current one. */
export function hasClaudeHooks(settingsFile: string, script: string, url: string, agent: string): boolean {
  if (!existsSync(script) || readFileSync(script, "utf8") !== HOOK_SCRIPT) return false;
  let settings: Record<string, any>;
  try {
    settings = readSettings(settingsFile);
  } catch {
    return false;
  }
  const commands = new Set<string>();
  for (const groups of Object.values(settings.hooks ?? {})) {
    if (Array.isArray(groups)) for (const g of groups) for (const h of g?.hooks ?? []) if (isOurs(h)) commands.add(h.command);
  }
  return HOOK_EVENTS.every((ev) => commands.has(command(script, ev, url, agent)));
}
