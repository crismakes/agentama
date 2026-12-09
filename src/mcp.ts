import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { HUMAN } from "./config.js";
import { Hub, HubError } from "./hub.js";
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

/** For tools without input: the SDK calls them with only `extra`. */
function guard0(fn: () => Promise<string> | string) {
  return async () => {
    try {
      return ok(await fn());
    } catch (e) {
      if (!(e instanceof HubError)) console.error(e);
      return fail(e);
    }
  };
}

export const MAX_WAIT_SECONDS = 600;

const line = (t: Task) =>
  `#${t.id} ${t.from_agent} → ${t.to_agent} [${t.status}]${t.batch ? ` (sent together: ${t.batch})` : ""}${t.parent ? ` (for #${t.parent})` : ""}: ${t.text.replace(/\s+/g, " ").slice(0, 100)}`;

/** One MCP server per request, bound to the calling agent's identity. */
export function createMcpServer(hub: Hub, agentId: string): McpServer {
  const server = new McpServer({ name: "agentama", version: "0.2.0" });

  server.registerTool(
    "whoami",
    {
      description: "Who you are on agentama, which other agents you can hand tasks to (and their conversations), and how it works. Call this first.",
    },
    guard0(async () => {
      const snap = hub.snapshot();
      const me = snap.agents.find((a) => a.id === agentId)!;
      // The conversation calling, not only the one agentama follows: the user may talk to the agent in another one.
      const mine = await hub.callerConversation(agentId);
      const lines = [
        `You are "${agentId}"${mine ? `, in conversation ${mine}` : ""}.`,
        "",
        "Agents (name, app, conversation, status):",
        ...snap.agents
          .filter((a) => a.id !== agentId)
          .map((a) => `- ${a.id} [${a.app}${a.session ? `, ${a.session}` : ""}, ${a.status}]${a.id === HUMAN ? " — the user" : ""}`),
        "",
        "How it works:",
        "- send(to, text) hands a task to another agent; it is delivered into that agent's conversation. Its answer comes back to you.",
        "- to= is an agent name or a conversation id (any of that agent's conversations, also ones the user opened by hand). Several at once: to=[a, b]; with together=true you get all answers in one message.",
        "- A new task to Codex or Antigravity opens a new conversation there, in the folder of its current one (folder= to pick another).",
        "  To go on in a conversation it already has (a follow-up, a fix), send to=<that conversation id>: answers tell you which one.",
        "- When you get a task, answer with reply(task, text). If you just finish your turn, your final answer is sent back instead.",
        "- If you hand part of a task to others, it stays open until their answers are in and you finish.",
        `- Send to "${HUMAN}" only for decisions the user must make.`,
        "- Put large content (code, logs) in git/files and send references (branch, commit, path), not the content.",
        me.pushes ? "- Tasks and answers arrive here as new messages after your turn ends: finish your turn instead of calling wait." : "- Answers reach you through wait (blocks without using tokens) or inbox: call wait after sending.",
      ];
      return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n");
    }),
  );

  server.registerTool(
    "send",
    {
      description:
        "Hand a task to another agent (by name or conversation id). It is delivered into that agent's conversation; its answer comes back to you. " +
        "By name, a new task opens a new conversation where the agent's app allows it; by conversation id, it goes on in that conversation.",
      inputSchema: {
        to: z.union([z.string(), z.array(z.string())]).describe('Agent name or conversation id, or several: ["codex", "review"].'),
        text: z.string().describe("What to do. Give the goal and how you will judge it done. Reference branches/commits/paths instead of pasting content."),
        together: z.boolean().optional().describe("With several agents: get all their answers in one message, once every one is done. Default: each answer as it comes."),
        for_task: z.number().int().optional().describe("The task of yours this serves (default: your newest open task)."),
        folder: z
          .string()
          .optional()
          .describe("Absolute path. Only for a task that opens a new conversation: work in this folder instead of the one the agent's current conversation is in."),
      },
    },
    guard(async ({ to, text, together, for_task, folder }) => {
      const tasks = await hub.sendAsync({ from: agentId, to, text, together, parent: for_task, folder });
      const me = hub.agentView(hub.agents.get(agentId)!);
      const how = me.pushes ? "It will be delivered here when it comes." : "Call wait to receive it.";
      return (
        tasks.map((t) => `Task #${t.id} → ${t.to_agent}${t.to_session ? ` (conversation ${t.to_session})` : hub.agents.get(t.to_agent) && hub.opensConversations(hub.agents.get(t.to_agent)!) ? " (in a new conversation)" : ""}.`).join("\n") +
        `\n${tasks.length > 1 && tasks[0].batch ? "All answers will come back together." : tasks.length > 1 ? "Each answer comes back as it is ready." : "The answer comes back to you."} ${how}`
      );
    }),
  );

  server.registerTool(
    "reply",
    {
      description: "Answer a task you were given. The answer is delivered back to whoever sent it.",
      inputSchema: {
        task: z.number().int().describe("Task id, e.g. 12 for task #12."),
        text: z.string().describe("What you did, where it is (branch, commit, files), test results, open questions. Short; reference, don't paste."),
      },
    },
    guard(({ task, text }) => {
      const t = hub.reply(agentId, task, text);
      return `Answered task #${t.id}; it goes back to ${t.from_agent}.`;
    }),
  );

  server.registerTool(
    "tasks",
    {
      description: "Your open tasks (to do, and sent and still waiting), or one task in full with id.",
      inputSchema: { id: z.number().int().optional().describe("Show this task in full, with its answer.") },
    },
    guard(({ id }) => {
      if (id != null) {
        const t = hub.store.task(id);
        if (!t) throw new HubError(`Unknown task #${id}`);
        return [line(t), "", t.text, ...(t.result != null ? ["", `Answer${t.result_auto ? " (final output)" : ""}:`, t.result] : [])].join("\n");
      }
      const { mine, sent } = hub.tasksOf(agentId);
      if (!mine.length && !sent.length) return "No open tasks.";
      return [
        mine.length ? "To do:" : "",
        ...mine.map(line),
        sent.length ? "Sent, waiting for an answer:" : "",
        ...sent.map(line),
      ]
        .filter(Boolean)
        .join("\n");
    }),
  );

  server.registerTool(
    "inbox",
    { description: "Take what is waiting for you: new tasks and answers to tasks you sent." },
    guard0(() => hub.takeInbox(agentId).text || "Nothing new."),
  );

  server.registerTool(
    "wait",
    {
      description:
        "Block until a task or an answer arrives for you, then return it. Returns 'Nothing yet' on timeout; call again to keep listening. Costs no tokens while waiting. Only for agents agentama cannot deliver into (whoami says so); the others get everything as new messages after their turn ends.",
      inputSchema: { timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional().describe("Default 240") },
    },
    guard(async ({ timeout_seconds }, extra) => {
      // An agent agentama delivers into must not block its turn: the hub only delivers once the turn has ended.
      if (hub.agents.get(agentId)?.driver.capabilities.pushes) {
        return "No need to wait here: agentama delivers tasks and answers into this conversation as new messages once your turn ends. Finish your turn.";
      }
      const text = await hub.wait(agentId, (timeout_seconds ?? 240) * 1000, extra.signal);
      return text ?? "Nothing yet. Call wait again to keep listening.";
    }),
  );

  return server;
}

