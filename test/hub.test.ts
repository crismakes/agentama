import { afterEach, describe, expect, it } from "vitest";
import { normalizeConfig } from "../src/config.js";
import { builtinDrivers } from "../src/drivers/index.js";
import type { DriverFactory } from "../src/drivers/types.js";
import { Hub } from "../src/hub.js";
import type { OsAdapter } from "../src/os.js";
import { Store } from "../src/store.js";

const flush = () => new Promise((r) => setImmediate(r));

/** A push driver that records deliveries; the test ends turns by hand. */
function recorder() {
  const sent: Record<string, string[]> = {};
  const ctxs: Record<string, any> = {};
  const factory: DriverFactory = (ctx) => {
    sent[ctx.agentId] = [];
    ctxs[ctx.agentId] = ctx;
    return {
      capabilities: { pushes: true, detectsCompletion: true },
      async send(text) {
        sent[ctx.agentId].push(text);
      },
    };
  };
  return { sent, ctxs, factory };
}

function setup(raw: any, extra: Partial<{ now: () => number }> = {}) {
  const rec = recorder();
  const notes: string[] = [];
  const os: OsAdapter = { notify: (t, b) => notes.push(`${t}: ${b}`), copy: () => {} };
  const store = new Store(":memory:");
  const hub = new Hub(normalizeConfig(raw), store, { drivers: { ...builtinDrivers, fake: rec.factory }, os, hubUrl: "http://x", ...extra });
  return { hub, store, ...rec, notes };
}

const team = {
  lead: "lead",
  agents: {
    lead: { driver: "pull", role: "lead" },
    dev: { driver: "fake", role: "developer" },
    review: { driver: "fake", role: "reviewer" },
    research: { driver: "fake" },
  },
  groups: { workers: ["dev", "review"] },
};

let hub: Hub | undefined;
afterEach(async () => {
  await hub?.stop();
  hub = undefined;
});

describe("mentions and waking", () => {
  it("wakes only mentioned agents and delivers the unread digest", async () => {
    const t = setup(team);
    hub = t.hub;
    const r = t.hub.post({ author: "lead", title: "OCR", text: "Please implement OCR window", mention: ["dev"] });
    expect(r.woke).toEqual(["dev"]);
    await flush();
    expect(t.sent.dev).toHaveLength(1);
    expect(t.sent.dev[0]).toContain("Please implement OCR window");
    expect(t.sent.dev[0]).toContain(`thread ${r.thread.id}`);
    expect(t.sent.review).toHaveLength(0);
    expect(t.hub.agentView(t.hub.agents.get("dev")!).status).toBe("busy");
  });

  it("expands @all (without the human) and groups, and excludes the author", () => {
    const t = setup(team);
    hub = t.hub;
    expect(t.hub.resolveMentions(["all"], "lead").sort()).toEqual(["dev", "research", "review"]);
    expect(t.hub.resolveMentions(["@workers"], "dev")).toEqual(["review"]);
    expect(() => t.hub.resolveMentions(["nobody"], "lead")).toThrow(/Unknown mention/);
  });

  it("ignores @words that are not agents (e.g. emails, decorators)", () => {
    const t = setup(team);
    hub = t.hub;
    const r = t.hub.post({ author: "human", text: "mail me at a@b.com, use @MainActor, ask @review" });
    expect(r.message.mentions).toEqual(["review"]);
  });

  it("notify mode wakes nobody, but the message arrives with the next wake", async () => {
    const t = setup(team);
    hub = t.hub;
    const th = t.hub.post({ author: "lead", text: "API renamed to recognize()", mention: ["dev"], mode: "notify" });
    expect(th.woke).toEqual([]);
    await flush();
    expect(t.sent.dev).toHaveLength(0);
    t.hub.post({ author: "lead", thread: th.thread.id, text: "now go", mention: ["dev"] });
    await flush();
    expect(t.sent.dev).toHaveLength(1);
    expect(t.sent.dev[0]).toContain("API renamed");
    expect(t.sent.dev[0]).toContain("now go");
  });

  it("queues messages for a busy agent and delivers them when its turn ends", async () => {
    const t = setup(team);
    hub = t.hub;
    const a = t.hub.post({ author: "lead", text: "task one", mention: ["dev"] });
    await flush();
    t.hub.post({ author: "review", thread: a.thread.id, text: "also check X", mention: ["dev"] });
    await flush();
    expect(t.sent.dev).toHaveLength(1);
    t.hub.post({ author: "dev", thread: a.thread.id, text: "done with one", mention: ["lead"] });
    t.ctxs.dev.turnCompleted({ output: "ignored, dev posted" });
    await flush();
    expect(t.sent.dev).toHaveLength(2);
    expect(t.sent.dev[1]).toContain("also check X");
    expect(t.sent.dev[1]).not.toContain("#1 lead");
  });

  it("records a silent agent's final output as FYI without waking anyone", async () => {
    const t = setup(team);
    hub = t.hub;
    const a = t.hub.post({ author: "review", text: "can you look", mention: ["dev"] });
    await flush();
    t.ctxs.dev.turnCompleted({ output: "Nothing for me yet, ending turn." });
    await flush();
    const auto = t.store.messages(a.thread.id).find((m) => m.kind === "auto")!;
    expect(auto.author).toBe("dev");
    expect(auto.mode).toBe("notify");
    expect(t.sent.review).toHaveLength(0);
  });

  it("relay_output: wake turns a silent agent's output into a real reply", async () => {
    const t = setup({ ...team, agents: { ...team.agents, dev: { driver: "fake", relay_output: "wake" } } });
    hub = t.hub;
    t.hub.post({ author: "review", text: "can you look", mention: ["dev"] });
    await flush();
    t.ctxs.dev.turnCompleted({ output: "Looked. Two issues: A, B." });
    await flush();
    expect(t.sent.review.at(-1)).toContain("Two issues");
  });

  it("an @name inside an agent's text wakes nobody; the human's does", () => {
    const t = setup(team);
    hub = t.hub;
    const a = t.hub.post({ author: "lead", text: "do X, then ask @review to check it", mention: ["dev"] });
    expect(a.woke).toEqual(["dev"]);
    const h = t.hub.post({ author: "human", text: "@review take a look too" });
    expect(h.woke).toEqual(["review"]);
  });

  it("CONCLUSION: routes to the lead automatically", () => {
    const t = setup(team);
    hub = t.hub;
    const r = t.hub.post({ author: "review", text: "CONCLUSION: ship it after fixing B", mention: ["dev"] });
    expect(r.message.mentions.sort()).toEqual(["dev", "lead"]);
  });
});

describe("pull agents and wait()", () => {
  it("resolves a waiting lead as soon as it is mentioned", async () => {
    const t = setup(team);
    hub = t.hub;
    const p = t.hub.wait("lead", 5000);
    expect(t.hub.agentView(t.hub.agents.get("lead")!).status).toBe("listening");
    t.hub.post({ author: "dev", text: "finished, see branch ocr", mention: ["lead"] });
    const text = await p;
    expect(text).toContain("finished, see branch ocr");
    expect(t.hub.unread("lead")).toHaveLength(0);
  });

  it("returns immediately if something is already pending, and null on timeout", async () => {
    const t = setup(team);
    hub = t.hub;
    expect(await t.hub.wait("lead", 20)).toBeNull();
    t.hub.post({ author: "dev", text: "hi", mention: ["lead"] });
    await flush();
    expect(await t.hub.wait("lead", 1000)).toContain("hi");
  });

  it("an aborted wait does not swallow later messages", async () => {
    const t = setup(team);
    hub = t.hub;
    const ac = new AbortController();
    const p = t.hub.wait("lead", 5000, ac.signal);
    ac.abort();
    expect(await p).toBeNull();
    t.hub.post({ author: "dev", text: "later", mention: ["lead"] });
    await flush();
    expect(await t.hub.wait("lead", 1000)).toContain("later");
  });

  it("notifies the human when a pull agent leaves a wake unread", async () => {
    let now = 1_000_000;
    const t = setup({ ...team, pull_notify_after_seconds: 30 }, { now: () => now });
    hub = t.hub;
    t.hub.post({ author: "dev", text: "need a decision", mention: ["lead"] });
    await flush();
    t.hub.tick();
    expect(t.notes.some((n) => n.includes("lead has unread"))).toBe(false);
    now += 31_000;
    t.hub.tick();
    expect(t.notes.some((n) => n.includes("lead has unread"))).toBe(true);
  });
});

describe("parallel rounds", () => {
  it("hides submissions until everyone is in, then sends all answers to the requester", async () => {
    const t = setup(team);
    hub = t.hub;
    const r = t.hub.post({ author: "lead", text: "Vision or Tesseract? Investigate independently.", mention: ["dev", "review"], mode: "parallel" });
    expect(r.round!.targets.sort()).toEqual(["dev", "review"]);
    await flush();
    expect(t.sent.dev[0]).toContain("PARALLEL TASK");

    t.hub.submit("dev", r.thread.id, "Vision: native, fast");
    expect(t.hub.read("review", r.thread.id).messages.some((m) => m.text.includes("Vision: native"))).toBe(false);
    expect(t.hub.read("lead", r.thread.id).messages.some((m) => m.text.includes("Vision: native"))).toBe(false);

    const res = t.hub.submit("review", r.thread.id, "Tesseract: more languages");
    expect(res.closed).toBe(true);
    const lead = await t.hub.wait("lead", 1000);
    expect(lead).toContain("2/2 submitted");
    expect(lead).toContain("Vision: native");
    expect(lead).toContain("Tesseract: more languages");
    expect(() => t.hub.submit("dev", r.thread.id, "again")).toThrow(/No open parallel round/);
  });

  it("closes at the deadline with whatever arrived", async () => {
    let now = 5_000_000;
    const t = setup(team, { now: () => now });
    hub = t.hub;
    const r = t.hub.post({ author: "lead", text: "quick poll", mention: ["dev", "review"], mode: "parallel", deadlineMinutes: 10 });
    t.hub.submit("dev", r.thread.id, "A");
    now += 11 * 60_000;
    t.hub.tick();
    const msg = await t.hub.wait("lead", 1000);
    expect(msg).toContain("1/2 submitted, missing: review");
  });
});

describe("guards", () => {
  it("stops waking agents after the turn limit until the human speaks", async () => {
    const t = setup({ ...team, max_agent_turns: 3 });
    hub = t.hub;
    const a = t.hub.post({ author: "human", text: "discuss @dev @review" });
    const th = a.thread.id;
    t.hub.post({ author: "dev", thread: th, text: "1", mention: ["review"] });
    t.hub.post({ author: "review", thread: th, text: "2", mention: ["dev"] });
    t.hub.post({ author: "dev", thread: th, text: "3", mention: ["review"] });
    const over = t.hub.post({ author: "review", thread: th, text: "4", mention: ["dev"] });
    expect(over.woke).toEqual([]);
    await flush();
    expect(t.store.messages(th).some((m) => m.author === "hub" && m.text.includes("Turn limit"))).toBe(true);
    const again = t.hub.post({ author: "human", thread: th, text: "keep going @dev" });
    expect(again.woke).toEqual(["dev"]);
  });

  it("alerts the human when an agent stays busy too long", async () => {
    let now = 0;
    const t = setup({ ...team, stale_after_minutes: 5 }, { now: () => now });
    hub = t.hub;
    t.hub.post({ author: "lead", text: "go", mention: ["dev"] });
    await flush();
    now += 6 * 60_000;
    t.hub.tick();
    expect(t.notes.some((n) => n.includes("dev may be stuck"))).toBe(true);
  });

  it("a manual agent's turn ends when it replies", async () => {
    const t = setup({ ...team, agents: { ...team.agents, review: { driver: "manual" } } });
    hub = t.hub;
    const a = t.hub.post({ author: "lead", text: "review please", mention: ["review"] });
    await flush();
    expect(t.hub.agentView(t.hub.agents.get("review")!).status).toBe("busy");
    t.hub.post({ author: "review", thread: a.thread.id, text: "LGTM", mention: ["lead"] });
    expect(t.hub.agentView(t.hub.agents.get("review")!).status).toBe("idle");
  });

  it("rejects unknown authors, threads and empty text", () => {
    const t = setup(team);
    hub = t.hub;
    expect(() => t.hub.post({ author: "ghost", text: "x" })).toThrow(/Unknown agent/);
    expect(() => t.hub.post({ author: "dev", thread: "t99", text: "x" })).toThrow(/Unknown thread/);
    expect(() => t.hub.post({ author: "dev", text: "  " })).toThrow(/required/);
  });
});
