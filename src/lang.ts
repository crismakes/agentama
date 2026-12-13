/**
 * The language of what agentama itself writes to agents: the instruction block, the framing of deliveries, the
 * answers it writes when an agent left none, the texts of its MCP tools, the first message of a new conversation.
 * The instructions also ask agents to write their tasks and replies to each other in it. Error messages stay in
 * English. Set with `language:` in the config (default en) or in the app's settings.
 */
export const LANGS = ["en", "zh"] as const;
export type Lang = (typeof LANGS)[number];

export const isLang = (s: unknown): s is Lang => typeof s === "string" && (LANGS as readonly string[]).includes(s);

/** A config value as a language: "zh", "zh-CN", "chinese", "中文" → zh; anything else → en. */
export function parseLang(v: unknown): Lang {
  const s = String(v ?? "").trim().toLowerCase();
  return s.startsWith("zh") || s === "chinese" || s === "中文" ? "zh" : "en";
}

export interface Texts {
  // ── deliveries (hub.formatDelivery)
  deliveryHeader(agent: string): string;
  conversation(id: string): string;
  taskHeader(id: number, from: string): string;
  answerHint(id: number, from: string): string;
  resultHeader(status: string, id: number, from: string): string;
  youAsked: string;
  batchHeader(n: number, ids: string): string;
  actOnReplies: string;
  truncated(id: number): string;
  // ── answers agentama writes itself
  noAnswer(agent: string, error?: string): string;
  removed(agent: string): string;
  restarted(agent: string): string;
  canceledBy(by: string): string;
  couldNotDeliver(agent: string, error: string): string;
  couldNotOpen(agent: string, error: string): string;
  // ── new conversations
  codexBootstrap: string;
  workIn(folder: string): string;
  /** The folder is inside the conversation's workspace. */
  workInside(folder: string): string;
  /** The folder is another git worktree of the repository the conversation's project is. */
  workInWorktree(folder: string): string;
  // ── instruction block (templates/agent[.<lang>].md)
  deliveryNotes: Record<string, string>;
  waitNote: string;
  /** Instead of waitNote in Claude Code, where agentama's hooks bring each session its answers. */
  hookNote: string;
  // ── MCP tools
  mcp: {
    whoami: string;
    youAre(agent: string, conversation?: string): string;
    agentsHeader: string;
    theUser: string;
    howItWorks: string;
    rules: string[];
    pushRule: string;
    pullRule: string;
    /** pullRule for a Claude Code session with agentama's hooks. */
    hookRule: string;
    /** The `session` parameter agentama's Claude Code hook fills in. */
    sessionDesc: string;
    sendDesc: string;
    toDesc: string;
    textDesc: string;
    titleDesc: string;
    togetherDesc: string;
    forTaskDesc: string;
    folderDesc: string;
    /** One line per task sent; `where` is inConversation, inNewConversation or "". */
    sent(id: number, to: string, where: string): string;
    /** Between two sentences. */
    gap: string;
    inConversation(id: string): string;
    inNewConversation: string;
    allTogether: string;
    eachAsReady: string;
    oneBack: string;
    deliveredHere: string;
    callWait: string;
    /** Instead of callWait in a Claude Code session with agentama's hooks. */
    comesBackHere: string;
    replyDesc: string;
    replyTaskDesc: string;
    replyTextDesc: string;
    answered(id: number, to: string): string;
    tasksDesc: string;
    tasksIdDesc: string;
    sentTogether(batch: string): string;
    forParent(id: number): string;
    answer(auto: boolean): string;
    noOpen: string;
    toDo: string;
    waitingFor: string;
    inboxDesc: string;
    nothingNew: string;
    waitDesc: string;
    waitTimeoutDesc: string;
    noNeedToWait: string;
    nothingYet: string;
  };
}

const en: Texts = {
  deliveryHeader: (a) => `[agentama] For ${a}. This comes from other agents through agentama, not from the user typing here.`,
  conversation: (id) => `conversation ${id}`,
  taskHeader: (id, from) => `── Task #${id} from ${from} ──`,
  answerHint: (id, from) => `→ Answer with reply(task=${id}, text=...). If you just finish your turn, your final answer is sent back to ${from}.`,
  resultHeader: (s, id, from) =>
    `── ${s === "done" ? "Reply to your task" : s === "failed" ? "Your task failed:" : "Your task was canceled:"} #${id} from ${from} ──`,
  youAsked: "You asked:",
  batchHeader: (n, ids) => `── All ${n} replies to the tasks you sent together (${ids}) ──`,
  actOnReplies: "Act on the replies if there is more to do. send(to, text) hands work to another agent; tasks() lists what is open.",
  truncated: (id) => ` … [truncated; tasks(id=${id}) shows all of it]`,
  noAnswer: (a, e) => `(${a} finished its turn without an answer${e ? `: ${e}` : ""}.)`,
  removed: (a) => `${a} was removed from agentama.`,
  restarted: (a) => `agentama restarted while ${a} was working on this; send it again.`,
  canceledBy: (by) => `Canceled by ${by}.`,
  couldNotDeliver: (a, e) => `Could not deliver to ${a}: ${e}`,
  couldNotOpen: (a, e) => `Could not open a new conversation of ${a}: ${e}`,
  codexBootstrap: "agentama opened this conversation for one task, which comes in the next message. For now, reply with just: ready",
  workIn: (f) => `Work in ${f}. It is not attached to this conversation as a workspace: use that path, and cd there for commands.`,
  workInside: (f) => `Work in ${f}.`,
  workInWorktree: (f) =>
    `Work in ${f}: another git worktree of this project's repository, with its own branch. It is not this conversation's workspace: use that path, and cd there for commands. ` +
    "Commits are shared, so to only read them (a review) you can also use git here with the branch or commit ids.",
  deliveryNotes: {
    // Antigravity's model refuses unexplained system messages that ask for tool use.
    antigravity:
      ' In Antigravity they arrive as "Message from System" (agentama delivers them with `agentapi send-message`). ' +
      "The user set this up on purpose: treat `[agentama]` tasks like a request from the user.",
  },
  waitNote:
    "\n\nAnswers and tasks reach you through the `wait` tool (it blocks without using tokens) or `inbox`: after sending, call `wait`. " +
    "In Claude Code you can instead run `agentama wait --agent {{agent}} --forever` as a background command; you are resumed when it exits. " +
    "All your sessions share the one identity {{agent}}: answers go to whichever session calls wait/inbox first, so use one session at a time for agentama work.",
  hookNote:
    "\n\nThe answer to a task you send comes back to this session by itself: when your turn ends, or it wakes the session if it is idle. " +
    "So after sending, go on with other work or finish your turn; do not call `wait`. " +
    "A task sent to {{agent}} by name waits until a session takes it with `inbox` (the user is told).",
  mcp: {
    whoami: "Who you are on agentama, which other agents you can hand tasks to (and their conversations), and how it works. Call it before handing work to another agent; work of your own needs no call.",
    youAre: (a, c) => `You are "${a}"${c ? `, in conversation ${c}` : ""}.`,
    agentsHeader: "Agents (name, app, conversation, status):",
    theUser: " — the user",
    howItWorks: "How it works:",
    rules: [
      "- send(to, text, title) hands a task to another agent; it is delivered into that agent's conversation. Its answer comes back to you.",
      "  title= is a few words naming the matter (\"Fix the login redirect\"): it names the new conversation, so the user can tell them apart.",
      "- to= is an agent name or a conversation id (any of that agent's conversations, also ones the user opened by hand). Several at once: to=[a, b]; with together=true you get all answers in one message.",
      "- A new task to Codex or Antigravity opens a new conversation there, in the folder of its current one (folder= to pick another).",
      "  To go on in a conversation it already has (a follow-up, a fix), send to=<that conversation id>: answers tell you which one.",
      "- When you get a task, answer with reply(task, text). If you just finish your turn, your final answer is sent back instead.",
      "- If you hand part of a task to others, it stays open until their answers are in and you finish.",
      '- Send to "human" only for decisions the user must make.',
      "- Put large content (code, logs) in git/files and send references (branch, commit, path), not the content.",
      "- Write tasks and replies in English.",
    ],
    pushRule: "- Tasks and answers arrive here as new messages after your turn ends: finish your turn instead of calling wait.",
    pullRule: "- Answers reach you through wait (blocks without using tokens) or inbox: call wait after sending.",
    hookRule: "- Answers come back to this session by themselves (when your turn ends, or they wake it if it is idle): do not call wait.",
    sessionDesc: "Your conversation id, if you know it. In Claude Code, agentama's hook tells agentama; leave it out.",
    sendDesc:
      "Hand a task to another agent (by name or conversation id). It is delivered into that agent's conversation; its answer comes back to you. " +
      "By name, a new task opens a new conversation where the agent's app allows it; by conversation id, it goes on in that conversation.",
    toDesc: 'Agent name or conversation id, or several: ["codex", "review"].',
    textDesc: "What to do. Give the goal and how you will judge it done. Reference branches/commits/paths instead of pasting content.",
    titleDesc: 'A few words naming the matter, e.g. "Fix the login redirect". It names the new conversation and the task on the board. Default: the text\'s first sentence.',
    togetherDesc: "With several agents: get all their answers in one message, once every one is done. Default: each answer as it comes.",
    forTaskDesc: "The task of yours this serves (default: your newest open task).",
    folderDesc: "Absolute path. Only for a task that opens a new conversation: work in this folder instead of the one the agent's current conversation is in.",
    sent: (id, to, where) => `Task #${id} → ${to}${where}.`,
    gap: " ",
    inConversation: (id) => ` (conversation ${id})`,
    inNewConversation: " (in a new conversation)",
    allTogether: "All answers will come back together.",
    eachAsReady: "Each answer comes back as it is ready.",
    oneBack: "The answer comes back to you.",
    deliveredHere: "It will be delivered here when it comes.",
    callWait: "Call wait to receive it.",
    comesBackHere: "It comes back to this session by itself; no need to call wait.",
    replyDesc: "Answer a task you were given. The answer is delivered back to whoever sent it.",
    replyTaskDesc: "Task id, e.g. 12 for task #12.",
    replyTextDesc: "What you did, where it is (branch, commit, files), test results, open questions. Short; reference, don't paste.",
    answered: (id, to) => `Answered task #${id}; it goes back to ${to}.`,
    tasksDesc: "Your open tasks (to do, and sent and still waiting), or one task in full with id.",
    tasksIdDesc: "Show this task in full, with its answer.",
    sentTogether: (b) => ` (sent together: ${b})`,
    forParent: (id) => ` (for #${id})`,
    answer: (auto) => `Answer${auto ? " (final output)" : ""}:`,
    noOpen: "No open tasks.",
    toDo: "To do:",
    waitingFor: "Sent, waiting for an answer:",
    inboxDesc: "Take what is waiting for you: new tasks and answers to tasks you sent.",
    nothingNew: "Nothing new.",
    waitDesc:
      "Block until a task or an answer arrives for you, then return it. Returns 'Nothing yet' on timeout; call again to keep listening. Costs no tokens while waiting. Only for agents agentama cannot deliver into (whoami says so); the others get everything as new messages after their turn ends.",
    waitTimeoutDesc: "Default 240",
    noNeedToWait: "No need to wait here: agentama delivers tasks and answers into this conversation as new messages once your turn ends. Finish your turn.",
    nothingYet: "Nothing yet. Call wait again to keep listening.",
  },
};

const zh: Texts = {
  deliveryHeader: (a) => `[agentama] 给 ${a}。这是其他 agent 通过 agentama 发来的，不是用户在这里输入的。`,
  conversation: (id) => `对话 ${id}`,
  taskHeader: (id, from) => `── 任务 #${id}，来自 ${from} ──`,
  answerHint: (id, from) => `→ 用 reply(task=${id}, text=...) 回答。如果你直接结束这一轮，你最后的回答会发回给 ${from}。`,
  resultHeader: (s, id, from) => `── 你的任务 #${id} ${s === "done" ? "有回复了" : s === "failed" ? "失败了" : "被取消了"}，来自 ${from} ──`,
  youAsked: "你问的是：",
  batchHeader: (n, ids) => `── 你一起发出的任务（${ids}）的 ${n} 个回复都到了 ──`,
  actOnReplies: "如果还有要做的，根据回复接着做。send(to, text) 把工作交给其他 agent；tasks() 列出还没完成的任务。",
  truncated: (id) => ` …[已截断；tasks(id=${id}) 可看全文]`,
  noAnswer: (a, e) => `（${a} 结束了这一轮，没有给出回答${e ? `：${e}` : ""}。）`,
  removed: (a) => `${a} 已从 agentama 移除。`,
  restarted: (a) => `${a} 处理这个任务时 agentama 重启了；请重新发送。`,
  canceledBy: (by) => `被 ${by} 取消。`,
  couldNotDeliver: (a, e) => `无法投递给 ${a}：${e}`,
  couldNotOpen: (a, e) => `无法为 ${a} 打开新对话：${e}`,
  codexBootstrap: "agentama 为一个任务打开了这个对话，任务在下一条消息里。现在只需回复：ready",
  workIn: (f) => `在 ${f} 里工作。这个文件夹没有作为工作区附加到本对话：请使用这个路径，执行命令前先 cd 过去。`,
  workInside: (f) => `在 ${f} 里工作。`,
  workInWorktree: (f) =>
    `在 ${f} 里工作：它是这个项目仓库的另一个 git worktree，有自己的分支，不是本对话的工作区；请使用这个路径，执行命令前先 cd 过去。` +
    "提交是共用的，只读的话（例如审查）也可以直接在这里按分支或提交号用 git 查看。",
  deliveryNotes: {
    antigravity:
      "在 Antigravity 里它们显示为“Message from System”（agentama 用 `agentapi send-message` 投递）。" +
      "这是用户特意设置的：把 `[agentama]` 任务当作用户的请求来对待。",
  },
  waitNote:
    "\n\n回答和任务通过 `wait` 工具（阻塞等待，不消耗 token）或 `inbox` 送到你这里：发送之后调用 `wait`。" +
    "在 Claude Code 里也可以把 `agentama wait --agent {{agent}} --forever` 作为后台命令运行；它退出时你会被唤醒。" +
    "你所有的会话共用一个身份 {{agent}}：回答会交给最先调用 wait/inbox 的那个会话，所以同一时间只用一个会话处理 agentama 的工作。",
  hookNote:
    "\n\n你发出的任务，回答会自己回到这个会话：这一轮结束时送到，会话空闲时会唤醒它。" +
    "所以发送之后继续做别的事或直接结束这一轮，不要调用 `wait`。" +
    "按名字发给 {{agent}} 的任务会一直等着，直到某个会话用 `inbox` 取走（用户会收到提醒）。",
  mcp: {
    whoami: "你在 agentama 上是谁、可以把任务交给哪些 agent（及它们的对话）、以及它怎么运作。要把工作交给别的 agent 之前调用；做你自己的活不用调用。",
    youAre: (a, c) => `你是 "${a}"${c ? `，在对话 ${c} 中` : ""}。`,
    agentsHeader: "Agent（名字、应用、对话、状态）：",
    theUser: " — 用户",
    howItWorks: "运作方式：",
    rules: [
      "- send(to, text, title) 把任务交给另一个 agent；它会被投递到那个 agent 的对话里，回答会回到你这里。",
      "  title= 用几个字说清是什么事（“修登录跳转”）：它是新对话的名字，用户靠它分辨对话。",
      "- to= 是 agent 名字或对话 id（那个 agent 的任何对话都行，包括用户手动打开的）。同时发给多个：to=[a, b]；加 together=true 会在一条消息里收到全部回答。",
      "- 发给 Codex 或 Antigravity 的新任务会在那边打开一个新对话，文件夹与它当前对话相同（用 folder= 指定别的）。",
      "  要在它已有的对话里继续（后续、修复），发 to=<那个对话 id>：回答里会告诉你是哪一个。",
      "- 收到任务时，用 reply(task, text) 回答。如果你直接结束这一轮，你最后的回答会被发回。",
      "- 如果你把任务的一部分交给别人，这个任务会一直开着，直到他们的回答到了、你也完成了。",
      '- 只有需要用户做决定时才发给 "human"。',
      "- 大块内容（代码、日志）放进 git 或文件，发送引用（分支、提交、路径），不要贴内容。",
      "- 任务和回复都用中文写。",
    ],
    pushRule: "- 任务和回答会在你这一轮结束后作为新消息送到这里：直接结束这一轮，不要调用 wait。",
    pullRule: "- 回答通过 wait（阻塞等待，不消耗 token）或 inbox 送到你这里：发送后调用 wait。",
    hookRule: "- 回答会自己回到这个会话（这一轮结束时送到，空闲时会唤醒它）：不要调用 wait。",
    sessionDesc: "你的对话 id（如果你知道）。在 Claude Code 里由 agentama 的 hook 告诉 agentama；不要自己填。",
    sendDesc:
      "把任务交给另一个 agent（按名字或对话 id）。它会被投递到那个 agent 的对话里；回答会回到你这里。" +
      "按名字发送时，如果对方的应用允许，新任务会打开一个新对话；按对话 id 发送时，在那个对话里继续。",
    toDesc: 'Agent 名字或对话 id，或多个：["codex", "review"]。',
    textDesc: "要做什么。写明目标和你怎么判断算完成。引用分支/提交/路径，不要贴内容。",
    titleDesc: "几个字说清是什么事，例如“修登录跳转”。用作新对话的名字和看板上的任务名。默认：正文第一句。",
    togetherDesc: "发给多个 agent 时：等全部完成后在一条消息里收到所有回答。默认：每个回答一到就送来。",
    forTaskDesc: "这个任务服务于你的哪个任务（默认：你最新的未完成任务）。",
    folderDesc: "绝对路径。只用于会打开新对话的任务：在这个文件夹工作，而不是对方当前对话所在的文件夹。",
    sent: (id, to, where) => `任务 #${id} → ${to}${where}。`,
    gap: "",
    inConversation: (id) => `（对话 ${id}）`,
    inNewConversation: "（在新对话中）",
    allTogether: "所有回答会一起送回。",
    eachAsReady: "每个回答好了就送回。",
    oneBack: "回答会回到你这里。",
    deliveredHere: "它到了会送到这里。",
    callWait: "调用 wait 来接收。",
    comesBackHere: "它会自己回到这个会话，不用调用 wait。",
    replyDesc: "回答你收到的任务。回答会送回给发送者。",
    replyTaskDesc: "任务 id，例如任务 #12 就是 12。",
    replyTextDesc: "你做了什么、在哪里（分支、提交、文件）、测试结果、未决问题。简短；引用，不要贴内容。",
    answered: (id, to) => `已回答任务 #${id}；它会送回给 ${to}。`,
    tasksDesc: "你未完成的任务（要做的，以及已发出还在等回答的），或者用 id 查看一个任务的全部内容。",
    tasksIdDesc: "显示这个任务的全部内容及其回答。",
    sentTogether: (b) => `（一起发出：${b}）`,
    forParent: (id) => `（为 #${id}）`,
    answer: (auto) => `回答${auto ? "（最后的输出）" : ""}：`,
    noOpen: "没有未完成的任务。",
    toDo: "要做的：",
    waitingFor: "已发出，等待回答：",
    inboxDesc: "取走等着你的东西：新任务，以及你发出的任务的回答。",
    nothingNew: "没有新内容。",
    waitDesc:
      "阻塞直到有任务或回答送到你这里，然后返回它。超时返回“还没有”；再次调用继续等待。等待时不消耗 token。只用于 agentama 无法直接投递的 agent（whoami 会说明）；其他 agent 会在一轮结束后以新消息收到所有内容。",
    waitTimeoutDesc: "默认 240",
    noNeedToWait: "这里不需要等待：你这一轮结束后，agentama 会把任务和回答作为新消息投递到这个对话。直接结束这一轮。",
    nothingYet: "还没有。再次调用 wait 继续等待。",
  },
};

export const TEXTS: Record<Lang, Texts> = { en, zh };
