import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { HUMAN } from "./config.js";
import { Hub, HubError } from "./hub.js";
import type { Texts } from "./lang.js";
import type { Task } from "./store.js";

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const fail = (e: unknown) => ({
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
  isError: true,
});

function guard<A>(fn: (args: A, extra: { signal: AbortSignal }) => Promise<string> | string) {
  return async (args: A, extra: { signal: AbortSignal }) => {
    try {
      return ok(await fn(args, extra));
    } catch (e) {
      if (!(e instanceof HubError)) console.error(e);
      return fail(e);
    }
  };
}

export const MAX_WAIT_SECONDS = 600;

const line = (t: Task, m: Texts["mcp"]) =>
  `#${t.id} ${t.from_agent} → ${t.to_agent} [${t.status}]${t.batch ? m.sentTogether(t.batch) : ""}${t.parent ? m.forParent(t.parent) : ""}: ${t.text.replace(/\s+/g, " ").slice(0, 100)}`;

/** One MCP server per request, bound to the calling agent's identity. */
export function createMcpServer(hub: Hub, agentId: string): McpServer {
  const server = new McpServer({ name: "agentama", version: "0.2.0" });
  // One server per request, so tool texts follow the language setting as it is now.
  const m = hub.tx.mcp;

  // Claude Code: MCP requests do not say which session sends them. agentama's hook announces each call (tool and
  // arguments) right before it; `session` is for callers that know their conversation id themselves.
  const session = z.string().optional().describe(m.sessionDesc);
  const callerOf = (tool: string, args: Record<string, unknown>): string | undefined =>
    (typeof args.session === "string" && args.session) || hub.sessionOfCall(agentId, tool, args);

  server.registerTool(
    "whoami",
    {
      description: m.whoami,
      inputSchema: { session },
    },
    guard(async (args) => {
      const session = callerOf("whoami", args);
      const snap = hub.snapshot();
      const me = snap.agents.find((a) => a.id === agentId)!;
      // The conversation calling, not only the one agentama follows: the user may talk to the agent in another one.
      const mine = session || (await hub.callerConversation(agentId));
      const lines = [
        m.youAre(agentId, mine ?? undefined),
        "",
        m.agentsHeader,
        ...snap.agents
          .filter((a) => a.id !== agentId)
          .map((a) => `- ${a.id} [${a.app}${a.session ? `, ${a.session}` : ""}, ${a.status}]${a.id === HUMAN ? m.theUser : ""}`),
        "",
        m.howItWorks,
        ...m.rules,
        me.pushes ? m.pushRule : session ? m.hookRule : m.pullRule,
      ];
      return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n");
    }),
  );

  server.registerTool(
    "send",
    {
      description: m.sendDesc,
      inputSchema: {
        to: z.union([z.string(), z.array(z.string())]).describe(m.toDesc),
        text: z.string().describe(m.textDesc),
        title: z.string().optional().describe(m.titleDesc),
        together: z.boolean().optional().describe(m.togetherDesc),
        for_task: z.number().int().optional().describe(m.forTaskDesc),
        folder: z.string().optional().describe(m.folderDesc),
        session,
      },
    },
    guard(async (args) => {
      const { to, text, title, together, for_task, folder } = args;
      const session = callerOf("send", args);
      const tasks = await hub.sendAsync({ from: agentId, to, text, title, together, parent: for_task, folder, fromSession: session || undefined });
      const me = hub.agentView(hub.agents.get(agentId)!);
      const how = me.pushes ? m.deliveredHere : session ? m.comesBackHere : m.callWait;
      const where = (t: Task) =>
        t.to_session ? m.inConversation(t.to_session) : hub.agents.get(t.to_agent) && hub.opensConversations(hub.agents.get(t.to_agent)!) ? m.inNewConversation : "";
      return (
        tasks.map((t) => m.sent(t.id, t.to_agent, where(t))).join("\n") +
        `\n${tasks.length > 1 && tasks[0].batch ? m.allTogether : tasks.length > 1 ? m.eachAsReady : m.oneBack}${m.gap}${how}`
      );
    }),
  );

  server.registerTool(
    "reply",
    {
      description: m.replyDesc,
      inputSchema: {
        task: z.number().int().describe(m.replyTaskDesc),
        text: z.string().describe(m.replyTextDesc),
      },
    },
    guard(({ task, text }) => {
      const t = hub.reply(agentId, task, text);
      return m.answered(t.id, t.from_agent);
    }),
  );

  server.registerTool(
    "tasks",
    {
      description: m.tasksDesc,
      inputSchema: { id: z.number().int().optional().describe(m.tasksIdDesc) },
    },
    guard(({ id }) => {
      if (id != null) {
        const t = hub.store.task(id);
        if (!t) throw new HubError(`Unknown task #${id}`);
        return [line(t, m), "", t.text, ...(t.result != null ? ["", m.answer(!!t.result_auto), t.result] : [])].join("\n");
      }
      const { mine, sent } = hub.tasksOf(agentId);
      if (!mine.length && !sent.length) return m.noOpen;
      return [
        mine.length ? m.toDo : "",
        ...mine.map((t) => line(t, m)),
        sent.length ? m.waitingFor : "",
        ...sent.map((t) => line(t, m)),
      ]
        .filter(Boolean)
        .join("\n");
    }),
  );

  server.registerTool(
    "inbox",
    { description: m.inboxDesc, inputSchema: { session } },
    guard((args) => {
      const session = callerOf("inbox", args);
      return hub.takeInbox(agentId, Infinity, session ? { session } : undefined).text || m.nothingNew;
    }),
  );

  server.registerTool(
    "wait",
    {
      description: m.waitDesc,
      inputSchema: { timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional().describe(m.waitTimeoutDesc), session },
    },
    guard(async (args, extra) => {
      const { timeout_seconds } = args;
      const session = callerOf("wait", args);
      // An agent agentama delivers into must not block its turn: the hub only delivers once the turn has ended.
      if (hub.agents.get(agentId)?.driver.capabilities.pushes) {
        return m.noNeedToWait;
      }
      const text = await hub.wait(agentId, (timeout_seconds ?? 240) * 1000, extra.signal, session ? { session } : undefined);
      return text ?? m.nothingYet;
    }),
  );

  return server;
}

