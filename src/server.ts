import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { homedir } from "node:os";
import { isAbsolute, resolve as resolvePath } from "node:path";
import YAML from "yaml";
import { dataFile, editConfigFile, HUMAN, type AgentConfig, type HubConfig } from "./config.js";
import { allowCodexTools, codexConfigFile, connectGuide, installMcp, renderInstructions } from "./connect.js";
import { detectApps, listAntigravityConversations, listCodexThreads, type DetectedApps } from "./discover.js";
import { builtinDrivers } from "./drivers/index.js";
import type { DriverFactory } from "./drivers/types.js";
import { appOf, Hub, HubError } from "./hub.js";
import { hasClaudeHooks, hookScriptPath, isHookEvent, preToolUse, removeClaudeHooks, stop as stopHook, WAIT_POLL_SECONDS, writeClaudeHooks } from "./hooks.js";
import {
  APP_AGENT,
  APPS,
  claudeSettingsFile,
  defaultPaths,
  hasInstructions,
  installAppMcp,
  isApp,
  mcpUrl as appMcpUrl,
  removeAppMcp,
  removeInstructions,
  runCommand,
  TODO,
  writeInstructions,
  type AppId,
  type OnboardPaths,
  type Runner,
} from "./onboard.js";
import { isLang, LANGS, type Lang } from "./lang.js";
import { createMcpServer, MAX_WAIT_SECONDS } from "./mcp.js";
import { systemOs, type OsAdapter } from "./os.js";
import { Store } from "./store.js";


async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HubError("Body must be JSON");
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}


/** Agent settings the app may set. Everything else in the config file is left alone. */
const EDITABLE = ["driver", "app", "session", "cwd", "preset"] as const;

function agentInput(b: any, base: AgentConfig | undefined, configDir: string): AgentConfig {
  const out: AgentConfig = { ...(base ?? { driver: "manual" }) };
  for (const k of EDITABLE) {
    if (!(k in (b ?? {}))) continue;
    const v = b[k];
    if (v === null || v === "") delete out[k];
    else out[k] = String(v).trim();
  }
  if (typeof out.cwd === "string") {
    const c = out.cwd.startsWith("~/") ? join(homedir(), out.cwd.slice(2)) : out.cwd;
    out.cwd = isAbsolute(c) ? c : resolvePath(configDir, c);
  }
  return out;
}

/** Write the hub's current team back to its config file, keeping comments and other keys. */
function persistTeam(config: HubConfig, changed: { agent?: string; removed?: string }) {
  if (!config.configPath) return;
  editConfigFile(config.configPath, (doc) => {
    if (changed.agent) {
      const a = { ...config.agents[changed.agent] };
      for (const k of Object.keys(a)) if (a[k] === undefined) delete a[k];
      const agents = doc.get("agents", true);
      if (!YAML.isMap(agents)) doc.set("agents", doc.createNode({}));
      (doc.get("agents", true) as YAML.YAMLMap).flow = false; // `agents: {}` would otherwise keep new entries inline
      const node = doc.createNode(a) as YAML.YAMLMap;
      node.flow = false;
      doc.setIn(["agents", changed.agent], node);
    }
    if (changed.removed) doc.deleteIn(["agents", changed.removed]);
  });
}

export interface StartOptions {
  host?: string;
  port?: number;
  os?: OsAdapter;
  drivers?: Record<string, DriverFactory>;
  log?: (msg: string) => void;
  tickMs?: number;
  /**
   * Rewrite the instruction blocks already installed in the apps if they differ from what this version writes, so an
   * update reaches every new conversation (`agentama serve`; off by default, since tests must not touch the real home).
   */
  refreshInstructions?: boolean;
  dbPath?: string;
  /** One-click setup: where the apps keep their files, how to run their CLIs, how to see what is installed (tests). */
  onboard?: {
    paths?: OnboardPaths;
    run?: Runner;
    detect?: () => DetectedApps;
    newestSession?: (app: AppId) => Promise<string | undefined>;
  };
}

/** The conversation agentama follows at first for a newly connected app: the most recent one. */
async function newestSession(app: AppId): Promise<string | undefined> {
  if (app === "codex") return listCodexThreads().find((t) => t.desktop)?.id;
  if (app === "antigravity") return (await listAntigravityConversations())[0]?.id;
  return undefined;
}

export interface RunningHub {
  hub: Hub;
  server: Server;
  url: string;
  close(): Promise<void>;
}

export async function startHub(config: HubConfig, opts: StartOptions = {}): Promise<RunningHub> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? config.port;
  const store = new Store(opts.dbPath ?? dataFile(config));
  const server = createServer();
  server.requestTimeout = 0; // wait() holds requests open
  server.headersTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  const hub = new Hub(config, store, {
    drivers: { ...builtinDrivers, ...(opts.drivers ?? {}) },
    os: opts.os ?? systemOs,
    hubUrl: url,
    log: opts.log,
    intro: (id) => renderInstructions(config, id),
  });

  // ── one-click setup of the apps agentama knows
  const paths = opts.onboard?.paths ?? defaultPaths();
  const run = opts.onboard?.run ?? runCommand;
  const detect = opts.onboard?.detect ?? detectApps;
  const firstSession = opts.onboard?.newestSession ?? newestSession;
  // Claude Code: hooks bring each session the answers to the tasks it sent (see hooks.ts).
  const claudeSettings = claudeSettingsFile(paths);
  const hookScript = hookScriptPath(paths.agentamaDir);
  /** The agent that stands for an app (the first one using its usual driver). */
  const agentFor = (app: AppId) =>
    [...hub.agents.values()].find((rt) => appOf(rt.config) === app && rt.config.driver === APP_AGENT[app].config.driver)?.id ?? null;
  const appStatus = (app: AppId, apps: DetectedApps) => {
    const agent = agentFor(app);
    const rt = agent ? hub.agents.get(agent)! : undefined;
    const mcpOk = !!agent && appMcpUrl(app, paths) === `${url}/mcp?agent=${agent}`;
    const instructions = hasInstructions(app, paths);
    const hooks = app !== "claude-code" || (!!agent && hasClaudeHooks(claudeSettings, hookScript, url, agent));
    return {
      app,
      installed: apps[app].installed,
      running: apps[app].running ?? null,
      agent,
      mcp: mcpOk,
      instructions,
      hooks,
      connected: !!agent && mcpOk && instructions && hooks,
      /** The app has called agentama's tools at least once. */
      live: rt?.mcpSeenAt != null,
      todo: TODO[app],
    };
  };
  const connectApp = async (app: AppId) => {
    let id = agentFor(app);
    if (!id) {
      const base = APP_AGENT[app].name;
      id = base;
      for (let n = 2; hub.agents.has(id); n++) id = `${base}-${n}`;
      const cfg = { ...APP_AGENT[app].config };
      const s = await firstSession(app).catch(() => undefined);
      if (s) cfg.session = s;
      hub.addAgent(id, cfg);
      persistTeam(config, { agent: id });
    }
    await installAppMcp(app, `${url}/mcp?agent=${id}`, paths, run);
    if (app === "claude-code") writeClaudeHooks(claudeSettings, hookScript, url, id);
    writeInstructions(app, renderInstructions(config, id), paths);
  };
  /**
   * Rewrite the instruction blocks already installed in the apps (and Claude Code's hooks, which go with them);
   * returns the apps where something changed.
   */
  const rewriteInstructions = () => {
    const rewritten: AppId[] = [];
    for (const app of APPS) {
      const id = agentFor(app);
      if (!id || !hasInstructions(app, paths)) continue;
      let hooks = false;
      try {
        hooks = app === "claude-code" && writeClaudeHooks(claudeSettings, hookScript, url, id);
      } catch (e) {
        opts.log?.(`could not update Claude Code's hooks: ${(e as Error).message}`); // the other apps still get theirs
      }
      if (writeInstructions(app, renderInstructions(config, id), paths) || hooks) rewritten.push(app);
    }
    return rewritten;
  };
  /**
   * The language agentama writes to agents in. The instruction blocks it already put in the apps are rewritten, so
   * every conversation (also ones opened later) reads them in the new language; conversations that already read the
   * old block keep it until they read the file again.
   */
  const setLanguage = (lang: Lang) => {
    config.language = lang;
    if (config.configPath) editConfigFile(config.configPath, (doc) => doc.set("language", lang));
    return rewriteInstructions();
  };
  if (opts.refreshInstructions) {
    try {
      const updated = rewriteInstructions();
      if (updated.length) opts.log?.(`updated the agentama instructions in: ${updated.join(", ")}`);
    } catch (e) {
      opts.log?.(`could not update the agentama instructions: ${(e as Error).message}`);
    }
  }
  const disconnectApp = async (app: AppId) => {
    removeInstructions(app, paths);
    if (app === "claude-code") removeClaudeHooks(claudeSettings, hookScript);
    await removeAppMcp(app, paths, run);
    const id = agentFor(app);
    if (id) {
      await hub.removeAgent(id);
      persistTeam(config, { removed: id });
    }
  };

  const sseClients = new Set<ServerResponse>();
  hub.on("event", (ev) => {
    const data = `data: ${JSON.stringify(ev)}\n\n`;
    for (const c of sseClients) c.write(data);
  });

  server.on("request", async (req, res) => {
    const u = new URL(req.url ?? "/", url);
    const path = u.pathname;
    try {
      // ── MCP (Streamable HTTP, stateless). Identity comes from ?agent=
      if (path === "/mcp") {
        const agent = u.searchParams.get("agent") ?? "";
        if (!hub.agents.has(agent)) {
          return send(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32600, message: `Add ?agent=<id> to the MCP URL. Known agents: ${[...hub.agents.keys()].join(", ")}` },
            id: null,
          });
        }
        if (req.method !== "POST") return send(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
        hub.markSeen(agent);
        const body = await readBody(req);
        const mcp = createMcpServer(hub, agent);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      // ── Claude Code hooks (hooks.ts): the body is the hook's input. 200 with what the hook prints, 204 for nothing.
      const hookMatch = path.match(/^\/api\/hooks\/claude-code\/([a-z-]+)$/);
      if (hookMatch && req.method === "POST") {
        const ev = hookMatch[1];
        const agent = u.searchParams.get("agent") ?? "";
        if (!isHookEvent(ev)) return send(res, 404, { error: `Unknown hook "${ev}"` });
        if (!hub.agents.has(agent)) return send(res, 404, { error: `Unknown agent "${agent}"` });
        const input = (await readBody(req)) ?? {};
        if (ev !== "wait") {
          const out = ev === "pre-tool" ? preToolUse(hub, agent, input) : stopHook(hub, agent, input);
          if (!out) return void res.writeHead(204).end();
          return send(res, 200, out);
        }
        // wait: hold the request until an answer for this session arrives (200, the text), the poll ends (204), or a
        // newer wait of the session takes over (410: the script stops).
        if (!input.session_id) return void res.writeHead(410).end();
        hub.noteSession(agent, input.session_id, input.cwd);
        const ac = new AbortController();
        res.on("close", () => ac.abort());
        const r = await hub.waitFor(agent, WAIT_POLL_SECONDS * 1000, { signal: ac.signal, scope: { session: input.session_id, own: true }, replace: true });
        if (r.text) {
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
          return void res.end(r.text);
        }
        return void res.writeHead(r.replaced ? 410 : 204).end();
      }

      // ── REST for the CLI and the menu bar app
      if (path === "/api/state" && req.method === "GET")
        return send(res, 200, { ...hub.snapshot(), hubUrl: url, configPath: config.configPath ?? null, language: config.language });
      // Settings: { language: "en" | "zh" }
      if (path === "/api/settings" && req.method === "GET") return send(res, 200, { language: config.language });
      if (path === "/api/settings" && req.method === "PUT") {
        const b = (await readBody(req)) ?? {};
        if (b.language === undefined) return send(res, 200, { language: config.language, rewritten: [] });
        if (!isLang(b.language)) throw new HubError(`language must be one of: ${LANGS.join(", ")}`);
        const rewritten = b.language === config.language ? [] : setLanguage(b.language);
        return send(res, 200, { language: config.language, rewritten });
      }

      // ── team setup (the app's connect window)
      const configDir = config.configPath ? dirname(config.configPath) : process.cwd();
      if (path === "/api/setup/apps" && req.method === "GET") return send(res, 200, detect());
      if (path === "/api/setup/onboard" && req.method === "GET") {
        const apps = detect();
        return send(res, 200, { apps: APPS.map((a) => appStatus(a, apps)) });
      }
      const onboardMatch = path.match(/^\/api\/setup\/onboard\/([^/]+)$/);
      if (onboardMatch && (req.method === "POST" || req.method === "DELETE")) {
        const app = decodeURIComponent(onboardMatch[1]);
        if (!isApp(app)) return send(res, 404, { error: `agentama cannot set up "${app}" by itself` });
        try {
          if (req.method === "POST") await connectApp(app);
          else await disconnectApp(app);
        } catch (e) {
          throw e instanceof HubError ? e : new HubError((e as Error).message);
        }
        return send(res, 200, { app: appStatus(app, detect()) });
      }
      if (path === "/api/setup/codex-threads" && req.method === "GET") {
        try {
          return send(res, 200, { threads: listCodexThreads() });
        } catch (e) {
          return send(res, 200, { threads: [], error: (e as Error).message });
        }
      }
      if (path === "/api/setup/antigravity-conversations" && req.method === "GET") {
        try {
          return send(res, 200, { conversations: await listAntigravityConversations() });
        } catch (e) {
          return send(res, 200, { conversations: [], error: (e as Error).message });
        }
      }
      if (path === "/api/agents" && req.method === "POST") {
        const b = (await readBody(req)) ?? {};
        const id = String(b.id ?? "").trim();
        hub.addAgent(id, agentInput(b, undefined, configDir));
        persistTeam(config, { agent: id });
        return send(res, 200, { agent: hub.agentView(hub.agents.get(id)!) });
      }
      const agentMatch = path.match(/^\/api\/agents\/([^/]+)$/);
      if (agentMatch && (req.method === "PUT" || req.method === "DELETE")) {
        const id = decodeURIComponent(agentMatch[1]);
        const rt = hub.agents.get(id);
        if (!rt) return send(res, 404, { error: `unknown agent "${id}"` });
        if (req.method === "DELETE") {
          await hub.removeAgent(id);
          persistTeam(config, { removed: id });
          return send(res, 200, { ok: true });
        }
        const b = (await readBody(req)) ?? {};
        await hub.updateAgent(id, agentInput(b, rt.config, configDir));
        persistTeam(config, { agent: id });
        return send(res, 200, { agent: hub.agentView(hub.agents.get(id)!) });
      }
      const connectMatch = path.match(/^\/api\/agents\/([^/]+)\/connect$/);
      if (connectMatch && req.method === "GET") {
        const id = decodeURIComponent(connectMatch[1]);
        if (!hub.agents.has(id)) return send(res, 404, { error: `unknown agent "${id}"` });
        return send(res, 200, connectGuide(config, id, url));
      }
      const installMatch = path.match(/^\/api\/agents\/([^/]+)\/install-mcp$/);
      if (installMatch && req.method === "POST") {
        const id = decodeURIComponent(installMatch[1]);
        if (!hub.agents.has(id)) return send(res, 404, { error: `unknown agent "${id}"` });
        try {
          return send(res, 200, { done: await installMcp(config, id, url) });
        } catch (e) {
          throw new HubError((e as Error).message);
        }
      }
      const allowMatch = path.match(/^\/api\/agents\/([^/]+)\/allow-tools$/);
      if (allowMatch && req.method === "POST") {
        const id = decodeURIComponent(allowMatch[1]);
        if (!hub.agents.has(id)) return send(res, 404, { error: `unknown agent "${id}"` });
        if (connectGuide(config, id, url).app !== "codex") throw new HubError(`only Codex asks before each agentama call`);
        if (!allowCodexTools(codexConfigFile())) throw new HubError(`agentama is not in ${codexConfigFile()} yet: do step 1 first`);
        return send(res, 200, { done: "Codex will call agentama's tools without asking. Quit and reopen Codex for it to apply." });
      }
      const instrMatch = path.match(/^\/api\/agents\/([^/]+)\/send-instructions$/);
      if (instrMatch && req.method === "POST") {
        const id = decodeURIComponent(instrMatch[1]);
        if (!hub.agents.has(id)) return send(res, 404, { error: `unknown agent "${id}"` });
        if (connectGuide(config, id, url).instructions.how !== "send") throw new HubError(`${id} cannot receive messages directly; paste the text instead`);
        hub.sendDirect(id, renderInstructions(config, id));
        return send(res, 200, { ok: true });
      }

      // ── tasks
      if (path === "/api/tasks" && req.method === "GET") {
        const list = u.searchParams.get("archived") ? hub.store.archivedTasks(Number(u.searchParams.get("limit") ?? 200)) : hub.store.listTasks(Number(u.searchParams.get("recent") ?? 100));
        return send(res, 200, { tasks: list.map((t) => hub.taskView(t)) });
      }
      // Archive finished tasks: { ids: [...] }, or all finished ones without ids.
      if (path === "/api/tasks/archive" && req.method === "POST") {
        const b = (await readBody(req)) ?? {};
        const ids = Array.isArray(b.ids) ? b.ids.map(Number) : undefined;
        return send(res, 200, { archived: hub.archive(ids) });
      }
      if (path === "/api/tasks" && req.method === "POST") {
        const b = (await readBody(req)) ?? {};
        const tasks = await hub.sendAsync({ from: b.from ?? HUMAN, to: b.to, text: b.text, title: b.title || undefined, together: !!b.together, parent: b.parent, folder: b.folder || undefined });
        return send(res, 200, { tasks });
      }
      const taskMatch = path.match(/^\/api\/tasks\/(\d+)(?:\/(reply|cancel|archive|unarchive))?$/);
      if (taskMatch) {
        const id = Number(taskMatch[1]);
        if (!taskMatch[2] && req.method === "GET") {
          const t = hub.store.task(id);
          return t ? send(res, 200, { task: hub.taskView(t), children: hub.store.children(id).map((c) => hub.taskView(c)) }) : send(res, 404, { error: `unknown task #${id}` });
        }
        if (taskMatch[2] === "reply" && req.method === "POST") {
          const b = (await readBody(req)) ?? {};
          return send(res, 200, { task: hub.reply(b.as ?? HUMAN, id, b.text) });
        }
        if (taskMatch[2] === "cancel" && req.method === "POST") return send(res, 200, { task: hub.cancel(id) });
        if (taskMatch[2] === "archive" && req.method === "POST") {
          hub.archive([id]);
          return send(res, 200, { task: hub.store.task(id) });
        }
        if (taskMatch[2] === "unarchive" && req.method === "POST") return send(res, 200, { task: hub.unarchive(id) });
      }

      if (path === "/api/wait" && req.method === "GET") {
        const agent = u.searchParams.get("agent") ?? "";
        const timeout = Math.min(Number(u.searchParams.get("timeout") ?? 240), MAX_WAIT_SECONDS);
        const ac = new AbortController();
        req.on("close", () => ac.abort());
        res.on("close", () => ac.abort());
        const session = u.searchParams.get("session");
        const text = await hub.wait(agent, timeout * 1000, ac.signal, session ? { session } : undefined);
        return send(res, 200, { text });
      }

      if (path === "/api/inbox" && req.method === "POST") {
        const agent = u.searchParams.get("agent") ?? "";
        if (!hub.agents.has(agent)) throw new HubError(`Unknown agent "${agent}"`);
        const session = u.searchParams.get("session");
        return send(res, 200, { text: hub.takeInbox(agent, Infinity, session ? { session } : undefined).text });
      }

      if (path === "/api/events" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": connected\n\n");
        sseClients.add(res);
        const ka = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(ka);
          sseClients.delete(res);
        });
        return;
      }

      if (path === "/" && req.method === "GET") {
        return send(res, 200, { name: "agentama", hint: "This is agentama. Use the agentama menu bar app, or the agentama CLI.", mcp: `${url}/mcp?agent=<id>` });
      }

      send(res, 404, { error: "not found" });
    } catch (e) {
      if (res.headersSent) return;
      if (e instanceof HubError) send(res, 400, { error: e.message });
      else {
        opts.log?.(`error: ${(e as Error).stack}`);
        send(res, 500, { error: (e as Error).message });
      }
    }
  });

  hub.start(opts.tickMs);

  return {
    hub,
    server,
    url,
    async close() {
      for (const c of sseClients) c.end();
      await hub.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    },
  };
}
