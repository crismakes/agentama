import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { HUMAN, type HubConfig } from "./config.js";
import { builtinDrivers } from "./drivers/index.js";
import type { DriverFactory } from "./drivers/types.js";
import { Hub, HubError } from "./hub.js";
import { createMcpServer, MAX_WAIT_SECONDS } from "./mcp.js";
import { systemOs, type OsAdapter } from "./os.js";
import { Store } from "./store.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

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

export interface StartOptions {
  host?: string;
  port?: number;
  os?: OsAdapter;
  drivers?: Record<string, DriverFactory>;
  log?: (msg: string) => void;
  tickMs?: number;
  dbPath?: string;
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
  const store = new Store(opts.dbPath ?? join(config.dataDir, "hub.db"));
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
  });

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

      // ── REST for the CLI and dashboard
      if (path === "/api/state" && req.method === "GET") return send(res, 200, hub.snapshot());

      const threadMatch = path.match(/^\/api\/threads\/([^/]+)$/);
      if (threadMatch && req.method === "GET") {
        const as = u.searchParams.get("as") ?? HUMAN;
        const limit = Number(u.searchParams.get("limit") ?? 200);
        const t = hub.store.getThread(threadMatch[1]);
        if (!t) return send(res, 404, { error: "unknown thread" });
        const messages = hub.store.lastMessages(t.id, limit).map((m) => (hub.visibleTo(m, as) ? m : { ...m, text: "(hidden until the round closes)" }));
        if (hub.agents.has(as) && messages.length) hub.store.setCursor(as, t.id, messages[messages.length - 1].id);
        return send(res, 200, { thread: t, participants: hub.store.participants(t.id), messages });
      }

      if (path === "/api/post" && req.method === "POST") {
        const b = (await readBody(req)) ?? {};
        const r = hub.post({
          author: b.as ?? HUMAN,
          text: b.text,
          thread: b.thread || undefined,
          title: b.title,
          mention: b.mention,
          mode: b.mode,
          urgent: b.urgent,
          deadlineMinutes: b.deadline_minutes,
        });
        return send(res, 200, { message: r.message, thread: r.thread, round: r.round ?? null, woke: r.woke });
      }

      if (path === "/api/submit" && req.method === "POST") {
        const b = (await readBody(req)) ?? {};
        return send(res, 200, hub.submit(b.as, b.thread, b.text));
      }

      const doneMatch = path.match(/^\/api\/agents\/([^/]+)\/done$/);
      if (doneMatch && req.method === "POST") {
        hub.markDone(decodeURIComponent(doneMatch[1]));
        return send(res, 200, { ok: true });
      }

      if (path === "/api/wait" && req.method === "GET") {
        const agent = u.searchParams.get("agent") ?? "";
        const timeout = Math.min(Number(u.searchParams.get("timeout") ?? 240), MAX_WAIT_SECONDS);
        const ac = new AbortController();
        req.on("close", () => ac.abort());
        res.on("close", () => ac.abort());
        const text = await hub.wait(agent, timeout * 1000, ac.signal);
        return send(res, 200, { text });
      }

      if (path === "/api/inbox" && req.method === "POST") {
        const agent = u.searchParams.get("agent") ?? "";
        if (!hub.agents.has(agent)) throw new HubError(`Unknown agent "${agent}"`);
        return send(res, 200, { text: hub.takeInbox(agent) });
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

      if ((path === "/" || path === "/index.html") && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(join(PKG_ROOT, "dashboard", "index.html")));
        return;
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
