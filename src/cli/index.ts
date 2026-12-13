#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { CONFIG_FILE, ensureDefaultConfig, HUMAN, loadConfig, type HubConfig } from "../config.js";
import { connectGuide, renderInstructions } from "../connect.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const program = new Command();

function config(opts: { config?: string }): HubConfig {
  return loadConfig(opts.config);
}

function hubUrl(opts: { url?: string; config?: string }): string {
  const env = process.env.AGENTAMA_URL ?? process.env.AGENT_HUB_URL; // the second: name before the rename
  if (opts.url) return opts.url.replace(/\/$/, "");
  if (env) return env.replace(/\/$/, "");
  let port = 7420;
  try {
    port = config(opts).port;
  } catch {
    /* default */
  }
  return `http://127.0.0.1:${port}`;
}

async function api(opts: any, path: string, init?: RequestInit): Promise<any> {
  const url = hubUrl(opts) + path;
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  } catch {
    console.error(`Cannot reach agentama at ${hubUrl(opts)}. Start it with: agentama serve`);
    process.exit(2);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(body.error ?? `HTTP ${res.status}`);
    process.exit(1);
  }
  return body;
}

const common = (c: Command) => c.option("-c, --config <path>", `path to ${CONFIG_FILE}`).option("--url <url>", "agentama's URL (default from config or AGENTAMA_URL)");

program.name("agentama").description("agentama: a bridge between coding agents in different apps. They hand each other tasks; answers come back.").version("0.2.0");

common(
  program
    .command("serve")
    .description("Start agentama in the background: the MCP endpoint and the API for the menu bar app")
    .option("-p, --port <n>", "port")
    .option("--no-notify", "no desktop notifications (the agentama app shows its own)"),
).action(async (opts) => {
  process.removeAllListeners("warning"); // silence node:sqlite ExperimentalWarning
  const { startHub } = await import("../server.js");
  let cfg = config(opts);
  if (!cfg.configPath) {
    const p = ensureDefaultConfig();
    console.log(`No ${CONFIG_FILE} in this folder or above: using ${p}`);
    cfg = loadConfig(p);
  }
  const { systemOs } = await import("../os.js");
  const os = opts.notify === false ? { ...systemOs, notify() {} } : systemOs;
  const running = await startHub(cfg, { port: opts.port ? Number(opts.port) : undefined, os, refreshInstructions: true, log: (m) => console.log(new Date().toLocaleTimeString(), m) });
  console.log(`agentama is running at ${running.url}. Add and connect agents in the agentama menu bar app.`);
  console.log(`  config:    ${cfg.configPath}`);
  console.log(`  MCP:       ${running.url}/mcp?agent=<id>`);
  console.log(`  agents:    ${[...running.hub.agents.values()].map((a) => `${a.id}(${a.config.driver})`).join(", ")}`);
  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
});

program
  .command("init")
  .description(`Create ${CONFIG_FILE} in the current directory`)
  .option("--force", "overwrite an existing file")
  .action((opts) => {
    const p = resolve(CONFIG_FILE);
    if (existsSync(p) && !opts.force) {
      console.error(`${CONFIG_FILE} already exists (use --force to overwrite).`);
      process.exit(1);
    }
    writeFileSync(
      p,
      `# agentama. Start it with: agentama serve
port: 7420

agents:
  claude:
    driver: pull            # Claude Code: it receives tasks and answers with the wait tool
    app: claude-code
  codex:
    driver: codex-desktop   # EXPERIMENTAL: delivers into an open Codex Desktop thread via \`codex queue\`
    session: CODEX_THREAD_ID
  review:
    driver: antigravity     # EXPERIMENTAL: delivers into an Antigravity conversation via \`agentapi send-message\`
    session: ANTIGRAVITY_CONVERSATION_ID
  # any agent can use  driver: manual  — copies the message to your clipboard and notifies you to paste it

# Codex and Antigravity open a new conversation for each new task (in the folder of the current one);
# add  new_conversations: false  to an agent to keep everything in its one session.
# max_task_depth: 6          # how far tasks may be handed on (A → B → C …)
# stale_after_minutes: 30    # alert when an agent has been busy this long
`,
    );
    console.log(`Wrote ${p}. Edit it, then:\n  agentama serve\n  agentama connect <agent>   # how to plug each agent in`);
  });

common(program.command("connect <agent>").description("Show how to connect an agent's app to agentama, and its instructions")).action((agent, opts) => {
  const cfg = config(opts);
  if (!cfg.agents[agent]) {
    console.error(`Unknown agent "${agent}". Known: ${Object.keys(cfg.agents).join(", ")}`);
    process.exit(1);
  }
  const g = connectGuide(cfg, agent, hubUrl(opts));
  console.log(`# 1. Give ${agent} the agentama MCP tools\n`);
  if (g.mcp.kind === "command") {
    console.log(`${g.mcp.command}${g.mcp.where === "project" ? "     # run it in the project folder; add -s user for every project" : ""}`);
    if (g.mcp.verified === false) console.log("(not verified yet with this app's desktop version)");
    console.log("");
  } else if (g.mcp.kind === "json") {
    console.log(`Add this to ${g.mcp.file} (merge into "mcpServers" if it has some), then refresh MCP servers in the app:\n\n${g.mcp.json}\n`);
  } else if (g.mcp.kind === "auto") {
    console.log("Nothing to do: agentama passes the MCP config to each headless run.\n");
  } else if (g.mcp.kind === "generic") {
    console.log(`HTTP (Streamable):  ${g.mcpUrl}\nstdio:              ${g.mcp.stdio}\n`);
  }
  const i = g.instructions;
  if (i.how === "send") {
    console.log(`# 2. Send these instructions as a message in ${agent}'s conversation (the agentama app can send them for you).`);
    console.log(`#    They belong to that conversation only, so do not put them in a global rules file.\n`);
  } else if (i.how === "file") {
    console.log(`# 2. Add these instructions to ${i.cwd ? join(i.cwd, i.file!) : i.file} (or run: agentama instructions ${agent} >> ${i.file})\n`);
  } else {
    console.log(`# 2. Paste these instructions into ${agent}'s conversation${i.file ? `, or add them to ${i.file}` : ""}\n`);
  }
  console.log(i.text);
});

common(program.command("instructions <agent>").description("Print the instruction block for an agent (paste into CLAUDE.md / AGENTS.md / GEMINI.md)")).action(
  (agent, opts) => {
    const cfg = config(opts);
    if (!cfg.agents[agent]) {
      console.error(`Unknown agent "${agent}"`);
      process.exit(1);
    }
    process.stdout.write(renderInstructions(cfg, agent));
  },
);

common(program.command("mcp").description("Run a stdio MCP server for one agent (bridges to the running agentama)").requiredOption("--agent <id>")).action(
  async (opts) => {
    const { runStdioBridge } = await import("../stdio.js");
    await runStdioBridge(hubUrl(opts), opts.agent);
  },
);

const statusMark: Record<string, string> = { queued: "·", working: "…", done: "✓", failed: "✗", canceled: "–" };

common(
  program
    .command("send <text...>")
    .description("Hand a task to agents (as the human by default). Their answers come back as notifications.")
    .requiredOption("--to <names>", "agent names or conversation ids, comma-separated")
    .option("--title <words>", "a few words naming the task; names the conversation it opens")
    .option("--together", "with several agents: one notification once all have answered")
    .option("--folder <path>", "for a task that opens a new conversation: the folder to work in")
    .option("--as <agent>", "sender", HUMAN),
).action(async (words, opts) => {
  const r = await api(opts, "/api/tasks", {
    method: "POST",
    body: JSON.stringify({ from: opts.as, to: String(opts.to).split(","), text: words.join(" "), title: opts.title, together: !!opts.together, folder: opts.folder ? resolve(opts.folder) : undefined }),
  });
  for (const t of r.tasks) console.log(`#${t.id} → ${t.to_agent}${t.to_session ? ` (${t.to_session})` : ""}`);
});

common(program.command("reply <task> <text...>").description("Answer a task (as the human by default)").option("--as <agent>", "who answers", HUMAN)).action(
  async (task, words, opts) => {
    const r = await api(opts, `/api/tasks/${Number(String(task).replace("#", ""))}/reply`, { method: "POST", body: JSON.stringify({ as: opts.as, text: words.join(" ") }) });
    console.log(`#${r.task.id} answered; it goes back to ${r.task.from_agent}.`);
  },
);

common(program.command("cancel <task>").description("Cancel a task; its sender is told")).action(async (task, opts) => {
  const r = await api(opts, `/api/tasks/${Number(String(task).replace("#", ""))}/cancel`, { method: "POST" });
  console.log(`#${r.task.id} canceled.`);
});

common(program.command("archive [tasks...]").description("Put finished tasks away (all finished ones without ids)")).action(async (tasks: string[], opts) => {
  const ids = tasks.map((t) => Number(String(t).replace("#", "")));
  const r = await api(opts, "/api/tasks/archive", { method: "POST", body: JSON.stringify(ids.length ? { ids } : {}) });
  console.log(r.archived.length ? `Archived ${r.archived.map((i: number) => "#" + i).join(", ")}.` : "Nothing to archive.");
});

common(program.command("status").description("Show agents and tasks")).action(async (opts) => {
  const s = await api(opts, "/api/state");
  console.log("Agents:");
  for (const a of s.agents) {
    const busy = a.status === "busy" && a.busySince ? ` ${Math.round((Date.now() - a.busySince) / 60000)}m` : "";
    console.log(`  ${a.pending ? "!" : " "} ${a.id.padEnd(12)} ${(a.status + busy).padEnd(12)} ${a.driver.padEnd(14)} ${a.session ?? ""}${a.attention ? `  ⚠ ${a.attention}` : ""}`);
  }
  console.log("Tasks:");
  for (const t of s.tasks.slice(0, 30)) {
    console.log(`  ${statusMark[t.status] ?? "?"} #${String(t.id).padEnd(4)} ${t.from_agent} → ${t.to_agent}  ${t.text.replace(/\s+/g, " ").slice(0, 70)}`);
  }
});

common(program.command("show <task>").description("Print a task and its answer")).action(async (task, opts) => {
  const d = await api(opts, `/api/tasks/${Number(String(task).replace("#", ""))}`);
  const t = d.task;
  console.log(`#${t.id} ${t.from_agent}${t.from_session ? ` (${t.from_session})` : ""} → ${t.to_agent}${t.to_session ? ` (${t.to_session})` : ""}  [${t.status}]\n`);
  console.log(t.text);
  if (t.result != null) console.log(`\n── answer${t.result_auto ? " (final output)" : ""} ──\n${t.result}`);
  for (const c of d.children) console.log(`\n  sub-task #${c.id} → ${c.to_agent} [${c.status}]`);
});

common(
  program
    .command("wait")
    .description("Block until a task or answer arrives for the agent, then print it. Exit code 3 on timeout.")
    .requiredOption("--agent <id>")
    .option("--timeout <seconds>", "give up after this long", "600")
    .option("--forever", "keep waiting until a message arrives")
    .option("--session <id>", "only what belongs to this conversation (a Claude Code session id), plus tasks sent by name"),
).action(async (opts) => {
  // One request waits at most 240 s: Node's fetch gives up on a response that takes longer than 300 s.
  const deadline = Date.now() + Number(opts.timeout) * 1000;
  for (;;) {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    const session = opts.session ? `&session=${encodeURIComponent(opts.session)}` : "";
    const r = await api(opts, `/api/wait?agent=${encodeURIComponent(opts.agent)}&timeout=${opts.forever ? 240 : Math.max(1, Math.min(left, 240))}${session}`);
    if (r.text) {
      console.log(r.text);
      return;
    }
    if (!opts.forever && Date.now() >= deadline - 500) {
      console.log("Nothing yet.");
      process.exit(3);
    }
  }
});

common(
  program
    .command("inbox")
    .description("Print and take what is waiting for an agent")
    .requiredOption("--agent <id>")
    .option("--session <id>", "only what belongs to this conversation (a Claude Code session id), plus tasks sent by name"),
).action(async (opts) => {
  const session = opts.session ? `&session=${encodeURIComponent(opts.session)}` : "";
  const r = await api(opts, `/api/inbox?agent=${encodeURIComponent(opts.agent)}${session}`, { method: "POST" });
  console.log(r.text || "Nothing new.");
});

program.parseAsync().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
