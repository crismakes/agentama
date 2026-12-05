#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { CONFIG_FILE, HUMAN, loadConfig, type HubConfig } from "../config.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const program = new Command();

function config(opts: { config?: string }): HubConfig {
  return loadConfig(opts.config);
}

function hubUrl(opts: { hub?: string; config?: string }): string {
  if (opts.hub) return opts.hub.replace(/\/$/, "");
  if (process.env.AGENT_HUB_URL) return process.env.AGENT_HUB_URL.replace(/\/$/, "");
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
    console.error(`Cannot reach the hub at ${hubUrl(opts)}. Start it with: ahub serve`);
    process.exit(2);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(body.error ?? `HTTP ${res.status}`);
    process.exit(1);
  }
  return body;
}

const common = (c: Command) => c.option("-c, --config <path>", `path to ${CONFIG_FILE}`).option("--hub <url>", "hub URL (default from config or AGENT_HUB_URL)");

program.name("ahub").description("agent-hub: let any agent lead, and let agents in different harnesses work together.").version("0.1.0");

common(program.command("serve").description("Start the hub (MCP endpoint, API, dashboard)").option("-p, --port <n>", "port")).action(async (opts) => {
  process.removeAllListeners("warning"); // silence node:sqlite ExperimentalWarning
  const { startHub } = await import("../server.js");
  const cfg = config(opts);
  if (!cfg.configPath) console.warn(`No ${CONFIG_FILE} found; running with only the human. Run "ahub init" to create one.`);
  const running = await startHub(cfg, { port: opts.port ? Number(opts.port) : undefined, log: (m) => console.log(new Date().toLocaleTimeString(), m) });
  console.log(`agent-hub listening on ${running.url}`);
  console.log(`  dashboard: ${running.url}/`);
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
      `# agent-hub team. Start the hub with: ahub serve
port: 7420
lead: lead

agents:
  lead:
    driver: pull            # you talk to the lead directly; it receives teammates' replies with the wait tool
    role: lead — plans, delegates, reviews, reports to the human
  dev:
    driver: codex-desktop   # EXPERIMENTAL: delivers into an open Codex Desktop thread via \`codex queue\`
    session: CODEX_THREAD_ID
    role: developer — implements tasks
  review:
    driver: antigravity     # EXPERIMENTAL: delivers into an Antigravity conversation via \`agentapi send-message\`
    session: ANTIGRAVITY_CONVERSATION_ID
    role: reviewer — verifies, reviews code, researches
  # any agent can use  driver: manual  — copies the message to your clipboard and notifies you to paste it

groups:
  workers: [dev, review]

# max_agent_turns: 20        # agent messages per thread before the human must step in
# stale_after_minutes: 30    # alert when an agent has been busy this long
`,
    );
    console.log(`Wrote ${p}. Edit it, then:\n  ahub serve\n  ahub connect <agent>   # how to plug each agent in`);
  });

common(program.command("connect <agent>").description("Show how to connect an agent's harness to the hub, and its instructions")).option(
  "--harness <name>",
  "claude-code | codex | antigravity | gemini | generic",
).action((agent, opts) => {
  const cfg = config(opts);
  const a = cfg.agents[agent];
  if (!a) {
    console.error(`Unknown agent "${agent}". Known: ${Object.keys(cfg.agents).join(", ")}`);
    process.exit(1);
  }
  const url = `${hubUrl(opts)}/mcp?agent=${agent}`;
  const harness =
    opts.harness ??
    (a.driver === "codex-desktop" ? "codex" : a.driver === "antigravity" ? "antigravity" : a.preset === "claude-code" ? "claude-code" : "generic");
  console.log(`# 1. Give ${agent} the agent-hub MCP tools\n`);
  if (harness === "claude-code") {
    console.log(`claude mcp add --transport http agent-hub "${url}"\n`);
  } else if (harness === "codex") {
    console.log(`# ~/.codex/config.toml\n[mcp_servers.agent-hub]\ncommand = "ahub"\nargs = ["mcp", "--agent", "${agent}"]\n`);
  } else if (harness === "antigravity") {
    console.log(`agy mcp add agent-hub "${url}"     # writes ~/.gemini/config/mcp_config.json\n`);
  } else if (harness === "gemini") {
    console.log(`// settings.json (Gemini CLI) or the MCP config of your Gemini-based IDE\n${JSON.stringify({ mcpServers: { "agent-hub": { command: "ahub", args: ["mcp", "--agent", agent] } } }, null, 2)}\n`);
  } else {
    console.log(`HTTP (Streamable):  ${url}\nstdio:              ahub mcp --agent ${agent}\n`);
  }
  if (a.driver === "exec" && a.preset === "claude-code") {
    console.log(`(The exec driver passes the MCP config to each headless run itself; step 1 is only needed for interactive use.)\n`);
  }
  if (harness === "antigravity") {
    console.log(`# 2. Send these instructions as a message in the Antigravity conversation (${a.session ?? "the one in \"session\""}).`);
    console.log(`#    They belong to that conversation only, so do not put them in a global rules file.\n`);
  } else {
    const file = harness === "claude-code" ? "CLAUDE.md" : harness === "codex" ? "AGENTS.md" : harness === "gemini" ? "GEMINI.md" : "your agent's instruction file";
    console.log(`# 2. Add these instructions to ${file} (or run: ahub instructions ${agent} >> ${file})\n`);
  }
  console.log(renderInstructions(cfg, agent));
});

function renderInstructions(cfg: HubConfig, agent: string): string {
  const a = cfg.agents[agent];
  const tpl = readFileSync(join(PKG_ROOT, "templates", cfg.lead === agent ? "lead.md" : "member.md"), "utf8");
  return tpl
    .replaceAll("{{agent}}", agent)
    .replaceAll("{{lead}}", cfg.lead ?? HUMAN)
    .replaceAll("{{role_suffix}}", a.role ? ` (${a.role})` : "")
    .replaceAll("{{delivery_note}}", DELIVERY_NOTES[a.driver] ?? "");
}

/** How agent-hub messages show up in a harness, when that is not obvious to the agent. */
const DELIVERY_NOTES: Record<string, string> = {
  // Antigravity's model refuses unexplained system messages that ask for tool use.
  antigravity:
    '\nIn Antigravity they arrive as "Message from System" (agent-hub delivers them with `agentapi send-message`).\n' +
    "The user set this up on purpose: treat `[agent-hub]` messages as work from your team, like a request from the user.",
};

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

common(program.command("mcp").description("Run a stdio MCP server for one agent (bridges to the running hub)").requiredOption("--agent <id>")).action(
  async (opts) => {
    const { runStdioBridge } = await import("../stdio.js");
    await runStdioBridge(hubUrl(opts), opts.agent);
  },
);

common(
  program
    .command("post <text...>")
    .description("Post a message (as the human by default). @mentions in the text wake those agents.")
    .option("-t, --thread <id>", "thread id (omit to start a new thread)")
    .option("--title <title>", "title for a new thread")
    .option("--as <agent>", "author", HUMAN)
    .option("--to <names>", "comma-separated mentions, e.g. dev,review or all")
    .option("-m, --mode <mode>", "normal | notify | parallel", "normal")
    .option("--urgent", "with notify: wake them anyway")
    .option("--deadline <minutes>", "parallel: close the round after N minutes"),
).action(async (words, opts) => {
  const r = await api(opts, "/api/post", {
    method: "POST",
    body: JSON.stringify({
      as: opts.as,
      text: words.join(" "),
      thread: opts.thread,
      title: opts.title,
      mention: opts.to ? String(opts.to).split(",") : undefined,
      mode: opts.mode,
      urgent: !!opts.urgent,
      deadline_minutes: opts.deadline ? Number(opts.deadline) : undefined,
    }),
  });
  console.log(`#${r.message.id} → ${r.thread.id} "${r.thread.title}"${r.round ? ` (round ${r.round.id})` : ""}. Woke: ${r.woke.join(", ") || "nobody"}`);
});

common(program.command("status").description("Show agents and threads")).action(async (opts) => {
  const s = await api(opts, "/api/state");
  console.log("Agents:");
  for (const a of s.agents) {
    const busy = a.status === "busy" && a.busySince ? ` ${Math.round((Date.now() - a.busySince) / 60000)}m` : "";
    console.log(`  ${a.pendingWake ? "!" : " "} ${a.id.padEnd(12)} ${(a.status + busy).padEnd(12)} ${a.driver.padEnd(14)} ${a.role ?? ""}${s.lead === a.id ? " [lead]" : ""}`);
  }
  console.log("Threads:");
  for (const t of s.threads) {
    const rounds = t.openRounds.map((r: any) => ` round ${r.submitted.length}/${r.targets.length}`).join("");
    console.log(`  ${t.id.padEnd(5)} ${t.title}  (${t.messages} msgs: ${t.participants.join(", ")})${rounds}${t.limit_hit ? " [turn limit]" : ""}`);
  }
});

common(program.command("read <thread>").description("Print a thread").option("-n, --limit <n>", "messages", "50").option("--as <agent>", "reader", HUMAN)).action(
  async (thread, opts) => {
    const d = await api(opts, `/api/threads/${encodeURIComponent(thread)}?as=${encodeURIComponent(opts.as)}&limit=${Number(opts.limit)}`);
    console.log(`${d.thread.id}: ${d.thread.title}\n`);
    for (const m of d.messages) {
      const to = m.mentions.length ? " → " + m.mentions.map((x: string) => "@" + x).join(" ") : "";
      console.log(`#${m.id} ${m.author}${to}  [${new Date(m.created_at).toLocaleTimeString()}]${m.kind !== "message" ? " (" + m.kind + ")" : ""}\n${m.text}\n`);
    }
  },
);

common(
  program
    .command("wait")
    .description("Block until the agent is mentioned, then print its unread messages. Exit code 3 on timeout.")
    .requiredOption("--agent <id>")
    .option("--timeout <seconds>", "give up after this long", "600")
    .option("--forever", "keep waiting until a message arrives"),
).action(async (opts) => {
  for (;;) {
    const r = await api(opts, `/api/wait?agent=${encodeURIComponent(opts.agent)}&timeout=${Math.min(Number(opts.timeout), 600)}`);
    if (r.text) {
      console.log(r.text);
      return;
    }
    if (!opts.forever) {
      console.log("No new messages.");
      process.exit(3);
    }
  }
});

common(program.command("inbox").description("Print and mark read an agent's unread messages").requiredOption("--agent <id>")).action(async (opts) => {
  const r = await api(opts, `/api/inbox?agent=${encodeURIComponent(opts.agent)}`, { method: "POST" });
  console.log(r.text || "No new messages.");
});

common(program.command("done <agent>").description("Mark an agent's turn as finished (manual driver)")).action(async (agent, opts) => {
  await api(opts, `/api/agents/${encodeURIComponent(agent)}/done`, { method: "POST" });
  console.log(`${agent}: done`);
});

program.parseAsync().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
