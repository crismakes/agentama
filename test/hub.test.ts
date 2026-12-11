import { afterEach, describe, expect, it } from "vitest";
import { normalizeConfig } from "../src/config.js";
import { builtinDrivers } from "../src/drivers/index.js";
import type { DriverContext, DriverFactory } from "../src/drivers/types.js";
import { Hub } from "../src/hub.js";
import type { OsAdapter } from "../src/os.js";
import { Store, titleFrom } from "../src/store.js";

const flush = () => new Promise((r) => setImmediate(r));

/** A push driver that records deliveries; the test ends turns by hand. */
function recorder(fail?: (agent: string) => string | undefined) {
  const sent: Record<string, string[]> = {};
  const ctxs: Record<string, DriverContext> = {};
  /** What each agent's app knows: other conversations it has, and those with a turn running now. */
  const apps: Record<string, { has: string[]; running: string[] }> = {};
  const factory: DriverFactory = (ctx) => {
    sent[ctx.agentId] = [];
    ctxs[ctx.agentId] = ctx;
    const app = (apps[ctx.agentId] = { has: [], running: [] });
    return {
      capabilities: { pushes: true, detectsCompletion: true },
      async send(text) {
        const err = fail?.(ctx.agentId);
        if (err) throw new Error(err);
        sent[ctx.agentId].push(text);
      },
      async hasConversation(id) {
        return app.has.includes(id);
      },
      async runningConversations() {
        return app.running;
      },
    };
  };
  return { sent, ctxs, apps, factory };
}

function setup(raw: any, opts: { fail?: (agent: string) => string | undefined; now?: () => number } = {}) {
  const rec = recorder(opts.fail);
  const notes: string[] = [];
  const os: OsAdapter = { notify: (t, b) => notes.push(`${t}: ${b}`), copy: () => {} };
  const store = new Store(":memory:");
  const h = new Hub(normalizeConfig(raw), store, { drivers: { ...builtinDrivers, fake: rec.factory }, os, hubUrl: "http://x", now: opts.now });
  hub = h;
  const end = async (agent: string, output?: string, error?: string) => {
    rec.ctxs[agent].turnCompleted({ output, error });
    await flush();
  };
  return { hub: h, store, ...rec, notes, end };
}

// a, b, c each live in their own app/conversation and can be woken by the hub.
const trio = {
  agents: {
    a: { driver: "fake", app: "claude-code", session: "conv-a" },
    b: { driver: "fake", app: "codex", session: "conv-b" },
    c: { driver: "fake", app: "antigravity", session: "conv-c" },
  },
};

let hub: Hub | undefined;
afterEach(async () => {
  await hub?.stop();
  hub = undefined;
});

describe("a hands a task to b and c", () => {
  it("delivers each answer to a as soon as it is ready", async () => {
    const t = setup(trio);
    const [tb, tc] = t.hub.send({ from: "a", to: ["b", "c"], text: "Check the login page" });
    await flush();
    expect(t.sent.b[0]).toContain(`Task #${tb.id} from a (Claude Code, conversation conv-a)`);
    expect(t.sent.c[0]).toContain(`Task #${tc.id} from a`);

    await t.end("b", "b: fixed in commit abc");
    expect(t.sent.a).toHaveLength(1);
    expect(t.sent.a[0]).toContain(`Reply to your task #${tb.id} from b (Codex, conversation conv-b)`);
    expect(t.sent.a[0]).toContain("b: fixed in commit abc");

    await t.end("a", "ok"); // a acted on b's answer
    await t.end("c", "c: looks fine");
    expect(t.sent.a).toHaveLength(2);
    expect(t.sent.a[1]).toContain(`Reply to your task #${tc.id} from c`);
    expect(t.sent.a[1]).toContain("c: looks fine");
    expect(t.store.task(tb.id)).toMatchObject({ status: "done", result_auto: true, result_seen: true });
  });

  it("queues an answer while a is busy, and delivers it when a's turn ends", async () => {
    const t = setup(trio);
    t.hub.send({ from: "a", to: ["b", "c"], text: "go" });
    await flush();
    await t.end("b", "b done");
    expect(t.sent.a).toHaveLength(1); // a is now busy with b's answer
    await t.end("c", "c done");
    expect(t.sent.a).toHaveLength(1);
    await t.end("a", "thanks");
    expect(t.sent.a).toHaveLength(2);
    expect(t.sent.a[1]).toContain("c done");
  });

  it("with together=true, delivers both answers in one message once both are in", async () => {
    const t = setup(trio);
    const [tb, tc] = t.hub.send({ from: "a", to: ["b", "c"], text: "Review independently", together: true });
    await flush();
    await t.end("b", "b's view");
    expect(t.sent.a).toHaveLength(0);
    await t.end("c", "c's view");
    expect(t.sent.a).toHaveLength(1);
    expect(t.sent.a[0]).toContain(`All 2 replies to the tasks you sent together (#${tb.id}, #${tc.id})`);
    expect(t.sent.a[0]).toContain("b's view");
    expect(t.sent.a[0]).toContain("c's view");
  });

  it("uses an explicit reply over the turn's final output", async () => {
    const t = setup(trio);
    const [tb] = t.hub.send({ from: "a", to: "b", text: "go" });
    await flush();
    t.hub.reply("b", tb.id, "the real answer");
    await t.end("b", "chatty final output");
    expect(t.store.task(tb.id)).toMatchObject({ status: "done", result: "the real answer", result_auto: false });
    expect(t.sent.a).toHaveLength(1);
    expect(t.sent.a[0]).toContain("the real answer");
    expect(t.sent.a[0]).not.toContain("chatty");
  });
});

describe("tasks handed on", () => {
  it("keeps b's task open while b waits for c, then answers it with b's next turn", async () => {
    const t = setup(trio);
    const [t1] = t.hub.send({ from: "a", to: "b", text: "Ship the feature" });
    await flush();
    const [t2] = t.hub.send({ from: "b", to: "c", text: "Review my branch" }); // b, mid-turn
    expect(t2.parent).toBe(t1.id);
    await t.end("b", "sent it to review");
    expect(t.store.task(t1.id)!.status).toBe("working");
    expect(t.sent.a).toHaveLength(0);

    await t.end("c", "LGTM");
    expect(t.sent.b[1]).toContain(`Reply to your task #${t2.id} from c`);
    await t.end("b", "Shipped, reviewed by c");
    expect(t.store.task(t1.id)).toMatchObject({ status: "done", result: "Shipped, reviewed by c" });
    expect(t.sent.a[0]).toContain("Shipped, reviewed by c");
  });

  it("refuses chains deeper than max_task_depth", async () => {
    const t = setup({ ...trio, max_task_depth: 1 });
    t.hub.send({ from: "a", to: "b", text: "1" });
    await flush();
    t.hub.send({ from: "b", to: "c", text: "2" });
    await flush();
    expect(() => t.hub.send({ from: "c", to: "a", text: "3" })).toThrow(/Too many hand-offs/);
  });

  it("does not close tasks when the user starts a turn in the app", async () => {
    const t = setup(trio);
    const [t1] = t.hub.send({ from: "a", to: "b", text: "go" });
    await flush();
    t.hub.send({ from: "b", to: "c", text: "help" });
    await t.end("b", "waiting for c");
    t.ctxs.b.turnStarted(); // the user types in b's app
    await t.end("b", "chat with the user");
    expect(t.store.task(t1.id)!.status).toBe("working");
  });
});

describe("delivery", () => {
  it("gives a push agent one new task per turn", async () => {
    const t = setup(trio);
    const [x, y] = [t.hub.send({ from: "a", to: "b", text: "first" })[0], t.hub.send({ from: "c", to: "b", text: "second" })[0]];
    await flush();
    expect(t.sent.b).toHaveLength(1);
    expect(t.sent.b[0]).toContain(`Task #${x.id}`);
    await t.end("b", "first done");
    expect(t.sent.b[1]).toContain(`Task #${y.id}`);
    expect(t.store.task(x.id)!.result).toBe("first done");
  });

  it("says where a message comes from, so the agent can tell it from the user", async () => {
    const t = setup(trio);
    t.hub.send({ from: "a", to: "conv-c", text: "by conversation id" });
    await flush();
    expect(t.sent.c[0]).toMatch(/^\[agentama\] For c\. This comes from other agents through agentama, not from the user typing here\./);
    expect(t.sent.c[0]).toContain("from a (Claude Code, conversation conv-a)");
    expect(t.sent.c[0]).toContain("reply(task=1");
  });

  it("fails a task it cannot deliver, and tells the sender", async () => {
    const t = setup(trio, { fail: (agent) => (agent === "b" ? "Antigravity is not running" : undefined) });
    const [tb] = t.hub.send({ from: "a", to: "b", text: "go" });
    await flush();
    await flush();
    expect(t.store.task(tb.id)).toMatchObject({ status: "failed", result: "Could not deliver to b: Antigravity is not running" });
    expect(t.sent.a[0]).toContain(`Your task failed: #${tb.id}`);
  });

  it("rejects unknown recipients and sending to yourself", () => {
    const t = setup(trio);
    expect(() => t.hub.send({ from: "a", to: "nobody", text: "x" })).toThrow(/No agent named or in conversation "nobody"/);
    expect(() => t.hub.send({ from: "a", to: "conv-a", text: "x" })).toThrow(/yourself/);
  });
});

describe("conversations agentama has not seen", () => {
  it("finds a conversation the user opened by hand, by asking the apps", async () => {
    const t = setup(trio);
    t.apps.b.has.push("conv-b2");
    expect(() => t.hub.send({ from: "a", to: "conv-b2", text: "x" })).toThrow(/No agent named or in conversation/);
    const [x] = await t.hub.sendAsync({ from: "a", to: "conv-b2", text: "Review what you changed here" });
    expect(x).toMatchObject({ to_agent: "b", to_session: "conv-b2" });
    // Known from now on, also to plain send.
    expect(t.hub.send({ from: "a", to: "conv-b2", text: "y" })[0].to_agent).toBe("b");
  });

  it("still rejects an id no app knows", async () => {
    const t = setup(trio);
    await expect(t.hub.sendAsync({ from: "a", to: "conv-zz", text: "x" })).rejects.toThrow(/No agent named or in conversation "conv-zz"/);
  });
});

describe("the conversation a task is sent from", () => {
  it("is the one with a turn running, when the user talks to the agent in another conversation", async () => {
    const t = setup(trio);
    t.apps.c.running.push("conv-c2");
    const [x] = await t.hub.sendAsync({ from: "c", to: "b", text: "What did you change?" });
    expect(x.from_session).toBe("conv-c2");
  });

  it("stays the followed one when that one is running", async () => {
    const t = setup(trio);
    t.apps.c.running.push("conv-c2", "conv-c");
    const [x] = await t.hub.sendAsync({ from: "c", to: "b", text: "go" });
    expect(x.from_session).toBe("conv-c");
  });

  it("does not hang a task from another conversation under the one being worked on", async () => {
    const t = setup(trio);
    const [first] = t.hub.send({ from: "a", to: "c", text: "Review the branch" });
    await flush();
    expect(t.store.task(first.id)!.status).toBe("working");
    t.apps.c.running.push("conv-c2");
    const [x] = await t.hub.sendAsync({ from: "c", to: "b", text: "Unrelated question" });
    expect(x.parent).toBeNull();
    const [y] = await t.hub.sendAsync({ from: "c", to: "b", text: "Part of the review", fromSession: "conv-c" });
    expect(y.parent).toBe(first.id);
  });
});

describe("pull agents and the human", () => {
  const team = { agents: { lead: { driver: "pull", app: "claude-code" }, b: { driver: "fake", session: "conv-b" } }, pull_notify_after_seconds: 0 };

  it("a pull agent sends, then gets the answer from wait", async () => {
    const t = setup(team);
    t.hub.send({ from: "lead", to: "b", text: "go" });
    await flush();
    const got = t.hub.wait("lead", 5000);
    await t.end("b", "done by b");
    expect(await got).toContain("done by b");
  });

  it("a pull agent gets tasks from wait and answers them with reply", async () => {
    const t = setup(team);
    const [x] = t.hub.send({ from: "b", to: "lead", text: "Please decide" });
    expect(await t.hub.wait("lead", 1000)).toContain(`Task #${x.id} from b`);
    t.hub.reply("lead", x.id, "Decided: yes");
    await flush();
    expect(t.sent.b[0]).toContain("Decided: yes");
  });

  it("nudges the human when a pull agent leaves something waiting", async () => {
    let now = 1000;
    const t = setup(team, { now: () => now });
    t.hub.send({ from: "b", to: "lead", text: "x" });
    t.hub.tick();
    now += 1000;
    t.hub.tick();
    expect(t.notes.some((n) => n.includes("lead has something waiting"))).toBe(true);
  });

  it("the human sends tasks and is notified of answers; agents can ask the human", async () => {
    const t = setup(team);
    const [x] = t.hub.send({ from: "human", to: "b", text: "Fix it" });
    await flush();
    await t.end("b", "Fixed");
    expect(t.notes.some((n) => n.startsWith("agentama: b replied") && n.includes(`#${x.id}`))).toBe(true);
    expect(t.store.task(x.id)!.result_seen).toBe(true);

    const [q] = t.hub.send({ from: "b", to: "human", text: "Ship now or wait?" });
    await flush();
    expect(t.notes.some((n) => n.startsWith("agentama: b asks you"))).toBe(true);
    expect(t.store.task(q.id)!.status).toBe("working");
    t.hub.reply("human", q.id, "Ship");
    await flush();
    await t.end("b", "Shipping");
    expect(t.sent.b.at(-1)).toContain("Ship");
  });

  it("cancels a task and tells the sender", async () => {
    const t = setup(trio);
    const [x] = t.hub.send({ from: "a", to: "b", text: "go" });
    await flush();
    t.hub.cancel(x.id);
    await t.end("b", "too late");
    expect(t.store.task(x.id)).toMatchObject({ status: "canceled", result: "Canceled by human." });
    expect(t.sent.a[0]).toContain(`Your task was canceled: #${x.id}`);
  });

  it("archives finished tasks off the board, keeps open ones, and can bring them back", async () => {
    const t = setup(trio);
    const [x] = t.hub.send({ from: "a", to: "b", text: "one" });
    const [y] = t.hub.send({ from: "a", to: "c", text: "two" });
    await flush();
    await t.end("b", "done one");
    expect(() => t.hub.archive([y.id])).toThrow(/still open/);
    expect(t.hub.archive()).toEqual([x.id]);
    expect(t.store.listTasks().map((k) => k.id)).toEqual([y.id]);
    expect(t.store.archivedTasks().map((k) => k.id)).toEqual([x.id]);
    expect(t.store.task(x.id)!.result).toBe("done one"); // still there for tasks(id)
    t.hub.unarchive(x.id);
    expect(t.store.listTasks().map((k) => k.id).sort()).toEqual([x.id, y.id].sort());
  });
});

describe("attention", () => {
  it("shows what an agent's app waits for, until the turn ends", async () => {
    const t = setup(trio);
    t.hub.send({ from: "a", to: "c", text: "go" });
    await flush();
    t.ctxs.c.attention?.("approve mcp agentama/whoami in Antigravity");
    expect(t.hub.agentView(t.hub.agents.get("c")!).attention).toBe("approve mcp agentama/whoami in Antigravity");
    await t.end("c", "done");
    expect(t.hub.agentView(t.hub.agents.get("c")!).attention).toBeNull();
  });

  it("alerts when an agent stays busy too long", async () => {
    let now = 0;
    const t = setup({ ...trio, stale_after_minutes: 1 }, { now: () => now });
    t.hub.send({ from: "a", to: "b", text: "go" });
    await flush();
    now = 61_000;
    t.hub.tick();
    expect(t.notes.some((n) => n.includes("b may be stuck"))).toBe(true);
  });
});

describe("after the hub restarts", () => {
  it("answers an app agent's open task with its next turn end, and fails a headless run that died", async () => {
    const store = new Store(":memory:");
    const rec = recorder();
    const raw = {
      agents: {
        a: { driver: "fake", session: "conv-a" },
        app: { driver: "fake", session: "conv-app" },
        cli: { driver: "exec", command: ["true"] },
      },
    };
    const make = () =>
      new Hub(normalizeConfig(raw), store, { drivers: { ...builtinDrivers, fake: rec.factory }, os: { notify() {}, copy() {} }, hubUrl: "http://x" });
    const first = make();
    const [ta, tc] = [first.send({ from: "a", to: "app", text: "x" })[0], first.send({ from: "a", to: "cli", text: "y" })[0]];
    store.markDelivered(ta.id, 1);
    store.markDelivered(tc.id, 1);

    const second = make(); // a new process, same database
    hub = second;
    second.start(60_000);
    await flush();
    expect(store.task(tc.id)).toMatchObject({ status: "failed", result: "agentama restarted while cli was working on this; send it again." });
    rec.ctxs.app.turnStarted(); // the driver sees the turn still running in the app
    rec.ctxs.app.turnCompleted({ output: "finished after the restart" });
    await flush();
    expect(store.task(ta.id)).toMatchObject({ status: "done", result: "finished after the restart" });
  });

  it("still knows which agents have connected over MCP", () => {
    const store = new Store(":memory:");
    const raw = { agents: { a: { driver: "fake", session: "conv-a" }, b: { driver: "fake", session: "conv-b" } } };
    const make = () =>
      new Hub(normalizeConfig(raw), store, { drivers: { ...builtinDrivers, fake: recorder().factory }, os: { notify() {}, copy() {} }, hubUrl: "http://x" });
    const first = make();
    first.markSeen("a");
    const seen = first.agentView(first.agents.get("a")!).mcpSeenAt;
    expect(seen).toEqual(expect.any(Number));

    const second = make(); // a new process, same database
    expect(second.agentView(second.agents.get("a")!).mcpSeenAt).toBe(seen);
    expect(second.agentView(second.agents.get("b")!).mcpSeenAt).toBeNull();
  });
});

describe("the database", () => {
  it("adds mcp_seen_at to an agent_state table from an older version", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const file = join(mkdtempSync(join(tmpdir(), "agentama-db-")), "hub.db");
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE agent_state(agent_id TEXT PRIMARY KEY, session TEXT); INSERT INTO agent_state VALUES('a', 'conv-a');");
    old.close();
    const store = new Store(file);
    expect(store.session("a")).toBe("conv-a");
    expect(store.mcpSeenAt("a")).toBeNull();
    store.setMcpSeenAt("a", 123);
    expect(store.mcpSeenAt("a")).toBe(123);
    expect(store.session("a")).toBe("conv-a");
  });
});

describe("a new conversation per task", () => {
  /** A push driver that can open conversations: records them and ends turns by hand. */
  function opener(folders: Record<string, string> = {}) {
    const opened: { text: string; intro: string; folder?: string; title: string }[] = [];
    /** What each agent's app knows: other conversations it has, and those with a turn running now. */
    const apps: Record<string, { has: string[]; running: string[] }> = {};
    const factory: DriverFactory = (ctx) => ({
      capabilities: { pushes: true, detectsCompletion: true },
      async hasConversation(id) {
        return (apps[ctx.agentId]?.has ?? []).includes(id);
      },
      async runningConversations() {
        return apps[ctx.agentId]?.running ?? [];
      },
      async send(text) {
        (sentTo[ctx.agentId] ??= []).push(`${ctx.getSession()}: ${text}`);
      },
      async folderOf(s) {
        return folders[s];
      },
      async openConversation(o) {
        if (o.title.includes("FAIL")) throw new Error("app not running");
        opened.push(o);
        ctx.setSession(`new-${opened.length}`);
      },
    });
    const sentTo: Record<string, string[]> = {};
    return { opened, sentTo, apps, factory };
  }

  function setupOpen(agents: Record<string, any>, folders?: Record<string, string>) {
    const op = opener(folders);
    const rec = recorder();
    const notes: string[] = [];
    const store = new Store(":memory:");
    const h = new Hub(normalizeConfig({ agents }), store, {
      drivers: { ...builtinDrivers, fake: rec.factory, opener: op.factory },
      os: { notify: (t, b) => notes.push(`${t}: ${b}`), copy: () => {} },
      hubUrl: "http://x",
      intro: (id) => `## agentama for ${id}`,
    });
    hub = h;
    const end = async (agent: string, output?: string) => {
      rec.ctxs[agent].turnCompleted({ output });
      await flush();
    };
    return { hub: h, store, ...op, sent: rec.sent, ctxs: rec.ctxs, notes, end };
  }

  const team = {
    a: { driver: "fake", session: "conv-a" },
    b: { driver: "fake", session: "conv-b" },
    d: { driver: "opener", app: "codex", session: "d-1" },
  };

  // The opener driver's turn ends come through the hub directly.
  const endD = async (h: Hub, output?: string) => {
    h.turnCompleted("d", { output });
    await flush();
  };

  it("records where each side works: the sender's conversation and the folder the new one opened in", async () => {
    const t = setupOpen({ ...team, d: { driver: "opener", app: "codex", session: "d-1" }, e: { driver: "opener", app: "codex", session: "e-1" } }, {
      "d-1": "/work/app",
      "e-1": "/work/site",
    });
    const [x] = t.hub.send({ from: "e", to: "d", text: "Build it", fromSession: "e-1" });
    for (let i = 0; i < 4; i++) await flush();
    expect(t.store.task(x.id)).toMatchObject({ from_folder: "/work/site", to_folder: "/work/app", to_session: "new-1" });
    // A conversation the app has no folder for (Antigravity's new ones): what earlier tasks saw there.
    expect(t.store.folderOfSession("new-1")).toBe("/work/app");
    expect(t.hub.taskView(t.store.task(x.id)!).to_place).toMatchObject({ folder: "/work/app", project: "app", branch: null });
  });

  it("asks a pull agent's app where its calling conversation works", async () => {
    const store = new Store(":memory:");
    const h = new Hub(normalizeConfig({ agents: { p: { driver: "pull", app: "claude-code" }, q: { driver: "pull" } } }), store, {
      drivers: builtinDrivers,
      os: { notify: () => {}, copy: () => {} },
      hubUrl: "http://x",
      pullFolder: (id, app) => (app === "claude-code" ? `/work/${id}` : undefined),
    });
    hub = h;
    const [x] = h.send({ from: "p", to: "q", text: "go" });
    await flush();
    expect(store.task(x.id)).toMatchObject({ from_folder: "/work/p", to_folder: null });
    h.takeInbox("q");
    await flush();
    expect(store.task(x.id)!.to_folder).toBeNull(); // q is not Claude Code: unknown
  });

  it("names the new conversation by the sender's title, else the text's first sentence", async () => {
    const t = setupOpen(team, { "d-1": "/work/app" });
    const [t1] = t.hub.send({ from: "a", to: "d", title: "  OCR   window ", text: "The user asked for this earlier. Build the OCR window." });
    expect(t1.title).toBe("OCR window");
    await flush();
    await flush();
    expect(t.opened[0].title).toBe("OCR window");
    expect(t.hub.taskView(t1).title).toBe("OCR window");
  });

  it("titles from the text: first sentence of the first line, without markdown, at most 40 characters", () => {
    expect(titleFrom("## **Fix** the login. Then test it.")).toBe("Fix the login");
    expect(titleFrom("\n\n总结 Seven 的修改。列出提交号。")).toBe("总结 Seven 的修改");
    expect(titleFrom("Bump v1.2 to v1.3\nsecond line")).toBe("Bump v1.2 to v1.3");
    expect(titleFrom("x".repeat(50))).toBe("x".repeat(40) + "…");
    expect(titleFrom("anything", "  Given  title ")).toBe("Given title");
  });

  it("opens one for each new task, in the folder of the current one, starting with the agent's instructions", async () => {
    const t = setupOpen(team, { "d-1": "/work/app" });
    const [t1] = t.hub.send({ from: "a", to: "d", text: "Build the OCR window" });
    expect(t1.to_session).toBeNull();
    await flush();
    await flush();
    expect(t.opened).toHaveLength(1);
    expect(t.opened[0]).toMatchObject({ intro: "## agentama for d", folder: "/work/app", title: "Build the OCR window" });
    expect(t.opened[0].text).toContain(`Task #${t1.id} from a`);
    expect(t.hub.sessionOf("d")).toBe("new-1");
    expect(t.store.task(t1.id)!.to_session).toBe("new-1");

    await endD(t.hub, "done: branch feat/ocr");
    expect(t.sent.a[0]).toContain(`Reply to your task #${t1.id} from d (Codex, conversation new-1)`);

    t.hub.send({ from: "a", to: "d", text: "Something else" });
    await flush();
    await flush();
    expect(t.opened).toHaveLength(2);
    expect(t.hub.sessionOf("d")).toBe("new-2");
  });

  it("goes on in a conversation when sent to its id, moving back to it once the current one is free", async () => {
    const t = setupOpen(team);
    t.hub.send({ from: "a", to: "d", text: "first" });
    await flush();
    await flush();
    await endD(t.hub, "ok");
    const [t2] = t.hub.send({ from: "a", to: "new-1", text: "a follow-up" });
    expect(t2).toMatchObject({ to_agent: "d", to_session: "new-1" });
    await flush();
    expect(t.opened).toHaveLength(1);
    expect(t.sentTo.d.at(-1)).toContain("new-1: [agentama]");
    await endD(t.hub, "ok");
    t.hub.send({ from: "a", to: "d", text: "new thing" });
    await flush();
    await flush();
    await endD(t.hub, "ok");
    t.hub.send({ from: "a", to: "new-1", text: "back to the first" });
    await flush();
    expect(t.hub.sessionOf("d")).toBe("new-1");
    expect(t.sentTo.d.at(-1)).toContain("back to the first");
  });

  it("hands work back into the conversation the task is in, and holds new tasks until that work is done", async () => {
    const t = setupOpen(team);
    const [t1] = t.hub.send({ from: "a", to: "d", text: "implement" });
    await flush();
    await flush();
    const [toB] = t.hub.send({ from: "d", to: "b", text: "review it" }); // child of t1
    expect(toB).toMatchObject({ parent: t1.id, from_session: "new-1" });
    await endD(t.hub, "sent to review"); // t1 stays open: its child is open
    const [t3] = t.hub.send({ from: "a", to: "d", text: "unrelated" });
    await flush();
    expect(t.opened).toHaveLength(1); // waits: new-1 has open work

    const [back] = t.hub.send({ from: "b", to: "d", text: "fix the null check" }); // b hands back, child of toB
    expect(back).toMatchObject({ to_session: "new-1" });
    await flush();
    expect(t.sentTo.d.at(-1)).toContain(`new-1: [agentama]`);
    expect(t.sentTo.d.at(-1)).toContain("fix the null check");
    await endD(t.hub, "fixed");
    await t.end("b", "approved");
    await flush();
    expect(t.sentTo.d.at(-1)).toContain("approved");
    await endD(t.hub, "all done");
    expect(t.store.task(t1.id)!.status).toBe("done");
    await flush();
    expect(t.opened).toHaveLength(2);
    expect(t.opened[1].text).toContain(`Task #${t3.id}`);
  });

  it("takes a folder for a task that opens a new conversation, and refuses it otherwise", async () => {
    const { tmpdir } = await import("node:os");
    const t = setupOpen({ ...team, e: { driver: "opener", session: "e-1", new_conversations: false } });
    t.hub.send({ from: "a", to: "d", text: "elsewhere", folder: tmpdir() });
    await flush();
    await flush();
    expect(t.opened[0].folder).toBe(tmpdir());
    expect(() => t.hub.send({ from: "a", to: "new-1", text: "x", folder: tmpdir() })).toThrow(/only applies to a task that opens a new conversation/);
    expect(() => t.hub.send({ from: "a", to: "b", text: "x", folder: tmpdir() })).toThrow(/cannot open new conversations/);
    expect(() => t.hub.send({ from: "a", to: "d", text: "x", folder: "relative/dir" })).toThrow(/absolute/);
    expect(() => t.hub.send({ from: "a", to: "d", text: "x", folder: "/no/such/dir" })).toThrow(/No such folder/);

    const [te] = t.hub.send({ from: "a", to: "e", text: "same conversation as always" });
    expect(te.to_session).toBe("e-1");
    await flush();
    expect(t.sentTo.e[0]).toContain("e-1: [agentama]");
  });

  it("fails the task and tells the sender when the conversation cannot be opened", async () => {
    const t = setupOpen(team);
    const [t1] = t.hub.send({ from: "a", to: "d", text: "FAIL please" });
    await flush();
    await flush();
    await flush();
    expect(t.store.task(t1.id)).toMatchObject({ status: "failed", result: "Could not open a new conversation of d: app not running" });
    expect(t.hub.agents.get("d")!.status).toBe("idle");
    expect(t.notes.some((n) => n.includes("could not start d"))).toBe(true);
  });

  it("delivers into a conversation the user opened by hand, and answers into the one the sender called from", async () => {
    // e is talked to by the user in e-2 (not the conversation agentama follows); it asks about d's d-7.
    const t = setupOpen({ ...team, e: { driver: "opener", app: "antigravity", session: "e-1" } });
    t.apps.d = { has: ["d-7"], running: [] };
    t.apps.e = { has: [], running: ["e-2"] };
    expect(await t.hub.callerConversation("e")).toBe("e-2"); // what whoami tells it
    expect(await t.hub.callerConversation("d")).toBe("d-1");
    const [x] = await t.hub.sendAsync({ from: "e", to: "d-7", text: "Which branch did you change?" });
    expect(x).toMatchObject({ to_agent: "d", to_session: "d-7", from_session: "e-2" });
    await flush();
    expect(t.opened).toHaveLength(0);
    expect(t.sentTo.d[0]).toMatch(/^d-7: \[agentama\]/);
    expect(t.sentTo.d[0]).toContain("from e (Antigravity, conversation e-2)");
    await endD(t.hub, "codex/share-copy-image in ~/.codex/worktrees/seven/share-copy-image");
    await flush();
    expect(t.hub.sessionOf("e")).toBe("e-2");
    expect(t.sentTo.e[0]).toMatch(/^e-2: \[agentama\]/);
    expect(t.sentTo.e[0]).toContain("codex/share-copy-image");
  });
});

describe("language", () => {
  it("writes deliveries and its own answers in Chinese when language is zh, and can switch while running", async () => {
    const t = setup({ ...trio, language: "zh" });
    const [x] = t.hub.send({ from: "a", to: "b", text: "做点事" });
    await flush();
    expect(t.sent.b[0]).toMatch(/^\[agentama\] 给 b。这是其他 agent 通过 agentama 发来的，不是用户在这里输入的。/);
    expect(t.sent.b[0]).toContain(`── 任务 #${x.id}，来自 a (Claude Code, 对话 conv-a) ──`);
    expect(t.sent.b[0]).toContain(`用 reply(task=${x.id}, text=...) 回答`);
    await t.end("b", undefined, "Service Unavailable");
    expect(t.store.task(x.id)).toMatchObject({ status: "failed", result: "（b 结束了这一轮，没有给出回答：Service Unavailable。）" });
    expect(t.sent.a[0]).toContain(`── 你的任务 #${x.id} 失败了，来自 b (Codex, 对话 conv-b) ──`);
    expect(t.sent.a[0]).toContain("你问的是： 做点事");

    t.hub.config.language = "en";
    t.hub.send({ from: "a", to: "c", text: "next" });
    await flush();
    expect(t.sent.c[0]).toMatch(/^\[agentama\] For c\./);
  });
});
