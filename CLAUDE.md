# agentama (package currently named agent-hub, CLI `ahub`)

A lightweight, open-source coordination layer for coding agents that live in different harnesses
(Claude Code, Codex Desktop, Antigravity, Gemini CLI, …). Any agent can be the lead. The hub keeps
conversation state and wakes agents; it never runs models or hosts sessions.

## Design decisions (and why)

- **Hub manages state, not execution.** OpenAgents-style hosting of every harness was rejected as too heavy.
  Agents keep working in their own apps/sessions; the human can always step into any of them directly.
- **The human talks to the lead in the lead's own app.** No separate chat UI as the input. The dashboard /
  future menu bar app is for overview and notifications (human may post there too, e.g. broadcasts).
- **Threads + per-agent read cursors.** Delivery is 1:1 per session, but conversations are many-to-many:
  each agent gets only the messages new to it (delta context, saves tokens).
- **Only explicit `mention` wakes agents.** `@name` inside an agent's prose wakes nobody (a live run showed
  "ask @review when done" waking review too early). Text `@name` parsing applies to the human only.
- **Deterministic coordination, no LLM in the hub.** Wake rules, queues, turn limits, parallel-round
  barriers, stale alerts are plain code. Judgment stays with agents.
- **Fallback relay is FYI by default.** If a woken agent ends its turn without posting, its final output is
  recorded with mode=notify (wakes nobody). `relay_output: wake` for CLIs that cannot use MCP.
- **Drivers degrade to `manual`** (clipboard + notification) so any harness works on day one.
- **Interfaces: MCP (Streamable HTTP, identity via `?agent=`) + CLI.** stdio bridge for stdio-only clients.
  Claude-specific features (hooks, slash commands) are optional extras, never core.

## Layout

- `src/hub.ts` — all coordination logic (post, wake/dispatch, rounds, wait, limits)
- `src/store.ts` — SQLite via built-in `node:sqlite` (Node ≥ 22.13)
- `src/drivers/` — `pull`, `exec` (preset `claude-code`), `codex-desktop` (experimental), `manual`, `human`
- `src/server.ts` — HTTP: `/mcp`, `/api/*`, SSE `/api/events`, dashboard; `src/mcp.ts` — MCP tools
- `src/cli/index.ts` — `ahub` CLI; `templates/` — lead/member instruction blocks; `dashboard/index.html`
- `test/` — unit tests with fake drivers; e2e over HTTP/MCP with simulated Codex rollout and CLI agents

## Commands

```bash
npm install && npm run build && npm test
npm link            # puts `ahub` on PATH
```

## The owner's real workflow (the first target)

Claude Code (desktop, Code tab) as lead; Codex Desktop as developer; Antigravity for review/verification/research.
Today Antigravity drives Codex by hand with:
`codex queue --thread <THREAD_ID> --resume --message '<task>'` (avoids the `already has an active writer` lock
that `codex exec resume` hits when the thread is open in Codex Desktop), then reads
`~/.codex/sessions/**/rollout-*-<THREAD_ID>.jsonl` for `task_started` (`turn_trigger: "queue"`) and
`task_complete`. The `codex-desktop` driver encodes exactly this.

## Next steps

1. Verify `codex-desktop` against real Codex Desktop: real rollout records (add a sanitized fixture under
   `test/fixtures/`), `codex queue` exit codes, `last_agent_message` location.
2. Antigravity driver: check `antigravity --help` for a chat/agent subcommand (VS Code has `code chat`),
   and look under `~/.gemini/` for per-turn conversation files. Until then use `manual`.
3. Try Claude Code desktop as lead (`driver: pull`): `wait` tool vs. `ahub wait --agent lead --forever` as a
   background command.
4. Rename package/CLI from agent-hub/ahub to agentama (npm name `agent-hub` is taken).
5. Later: tasks with dependencies on top of threads; macOS menu bar app (SwiftUI `MenuBarExtra`) reading the API.

Known gap: a headless reviewer in a live test could not run `git show` despite `--allowedTools Bash(git:*)`;
not investigated.
