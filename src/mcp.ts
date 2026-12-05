import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Hub, HubError } from "./hub.js";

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

/** One MCP server per request, bound to the calling agent's identity. */
export function createMcpServer(hub: Hub, agentId: string): McpServer {
  const server = new McpServer({ name: "agent-hub", version: "0.1.0" });

  server.registerTool(
    "whoami",
    {
      description: "Who you are on the agent-hub team, who else is on it (roles, status), and how to collaborate. Call this first.",
    },
    guard0(() => {
      const snap = hub.snapshot();
      const me = snap.agents.find((a) => a.id === agentId)!;
      const lines = [
        `You are "${agentId}"${me.role ? ` — ${me.role}` : ""}.${snap.lead === agentId ? " You are the LEAD." : ""}`,
        snap.lead ? `Lead: ${snap.lead}` : "",
        "",
        "Team:",
        ...snap.agents.map((a) => `- ${a.id}${a.role ? ` (${a.role})` : ""} [${a.driver}, ${a.status}]`),
        Object.keys(snap.groups).length ? `Groups: ${Object.entries(snap.groups).map(([g, m]) => `@${g}=${m.join(",")}`).join("  ")}` : "",
        "",
        "How it works:",
        "- Conversations happen in threads. post() writes to a thread (omit thread to start one).",
        "- Only agents listed in post(mention=[...]) are woken; an @name inside the text wakes nobody. Mention only who must act next. \"all\" reaches everyone except the human.",
        "- mode=notify: FYI, nobody is woken (they see it next time they wake). urgent=true wakes them anyway.",
        "- mode=parallel: everyone mentioned works on it independently; answers sent with submit() stay hidden until all are in.",
        "- Start a message with 'CONCLUSION:' to hand a finished discussion to the lead.",
        "- @human only for decisions that need the human.",
        "- Put large content (code, logs) in git/files and post references (branch, commit, path), not the content.",
      ];
      return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n");
    }),
  );

  server.registerTool(
    "inbox",
    { description: "Return your unread messages from all your threads and mark them read." },
    guard0(() => hub.takeInbox(agentId) || "No new messages."),
  );

  server.registerTool(
    "wait",
    {
      description:
        "Block until someone @mentions you (or a parallel round you started closes), then return your unread messages. " +
        "Returns early with 'No new messages yet' on timeout; call again to keep listening. Costs no tokens while waiting.",
      inputSchema: { timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional().describe("Default 240") },
    },
    guard(async ({ timeout_seconds }, extra) => {
      const text = await hub.wait(agentId, (timeout_seconds ?? 240) * 1000, extra.signal);
      return text ?? "No new messages yet. Call wait again to keep listening.";
    }),
  );

  server.registerTool(
    "post",
    {
      description:
        "Post a message to a thread. Omit `thread` to start a new one (give a `title`). Only agents listed in `mention` are woken; @names inside the text are just text.",
      inputSchema: {
        text: z.string().describe("Message body. Prefer references (branch, commit, file path) over pasting large content."),
        thread: z.string().optional().describe("Thread id, e.g. t3. Omit to create a new thread."),
        title: z.string().optional().describe("Title for a new thread."),
        mention: z.array(z.string()).optional().describe('Agents/groups to address, e.g. ["dev"], ["reviewers"], ["all"].'),
        mode: z
          .enum(["normal", "notify", "parallel"])
          .optional()
          .describe("normal (default): wake mentioned agents. notify: FYI, wake nobody. parallel: independent tasks, answers via submit()."),
        urgent: z.boolean().optional().describe("With mode=notify: wake the mentioned agents anyway."),
        deadline_minutes: z.number().positive().optional().describe("mode=parallel: close the round after this long even if answers are missing."),
      },
    },
    guard(({ text, thread, title, mention, mode, urgent, deadline_minutes }) => {
      const r = hub.post({ author: agentId, text, thread, title, mention, mode, urgent, deadlineMinutes: deadline_minutes });
      return (
        `Posted #${r.message.id} in thread ${r.thread.id} ("${r.thread.title}").` +
        (r.round ? ` Parallel round ${r.round.id} opened for: ${r.round.targets.join(", ")}.` : "") +
        (r.woke.length ? ` Woke: ${r.woke.join(", ")}.` : " Nobody woken.")
      );
    }),
  );

  server.registerTool(
    "submit",
    {
      description: "Submit your answer to a PARALLEL TASK. Hidden from the other participants until everyone has submitted.",
      inputSchema: { thread: z.string(), text: z.string() },
    },
    guard(({ thread, text }) => {
      const r = hub.submit(agentId, thread, text);
      return r.closed
        ? `Submitted. Everyone is in: round ${r.round.id} closed and the answers were sent to ${r.round.created_by}.`
        : `Submitted to round ${r.round.id}. Waiting for the others.`;
    }),
  );

  server.registerTool(
    "read",
    {
      description: "Read the recent history of a thread (oldest first).",
      inputSchema: { thread: z.string(), limit: z.number().int().min(1).max(500).optional().describe("Default 50") },
    },
    guard(({ thread, limit }) => {
      const { thread: t, messages } = hub.read(agentId, thread, limit ?? 50);
      return [
        `Thread ${t.id}: ${t.title}`,
        ...messages.map(
          (m) =>
            `#${m.id} ${m.author}${m.mentions.length ? " → " + m.mentions.map((x) => "@" + x).join(" ") : ""}` +
            `${m.kind === "submission" ? " [submission]" : ""}:\n${m.text}`,
        ),
      ].join("\n\n");
    }),
  );

  server.registerTool(
    "threads",
    { description: "List threads, with your unread counts." },
    guard0(() => {
      const list = hub.listThreadsFor(agentId);
      if (!list.length) return "No threads yet.";
      return list
        .map((t) => `${t.id}  ${t.title}${t.mine ? "" : "  (not a participant)"}${t.unread ? `  — ${t.unread} unread` : ""}${t.openRound ? "  — PARALLEL TASK open for you" : ""}`)
        .join("\n");
    }),
  );

  server.registerTool(
    "done",
    {
      description: "Tell the hub your turn is over. Only needed if your harness cannot report it (e.g. manual driver) and you did not post.",
    },
    guard0(() => {
      hub.markDone(agentId);
      return "Marked as done.";
    }),
  );

  return server;
}
