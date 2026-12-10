import type { AgentConfig } from "../config.js";
import type { Lang } from "../lang.js";

export interface DriverCapabilities {
  /** The hub can deliver a message into the agent's session on its own. */
  pushes: boolean;
  /** The driver reports when the agent's turn ends (otherwise the agent posting a reply ends its turn). */
  detectsCompletion: boolean;
}

export interface TurnResult {
  /** The agent's final output for the turn, if the driver can see it. Used as a fallback reply. */
  output?: string;
  error?: string;
}

export interface DriverContext {
  agentId: string;
  config: AgentConfig;
  /** Base URL of the hub, e.g. http://127.0.0.1:7420 */
  hubUrl: string;
  getSession(): string | undefined;
  setSession(id: string): void;
  /** The agent started a turn (possibly one the user started by hand in the harness). */
  turnStarted(): void;
  /** The agent finished its turn. */
  turnCompleted(result?: TurnResult): void;
  /** Something in the app waits for the human (e.g. a tool approval); null when it no longer does. */
  attention?(what: string | null): void;
  notify(title: string, body: string): void;
  copy(text: string): void;
  log(msg: string): void;
}

export interface NewConversation {
  /** The task's delivery: the new conversation's first message for the agent. */
  text: string;
  /** What the agent must know about agentama (its instruction block). */
  intro: string;
  /** The folder to work in; the app's default when absent. */
  folder?: string;
  /** A short title for the conversation. */
  title: string;
  /** The language agentama writes to agents in (default en). */
  lang?: Lang;
}

export interface Driver {
  readonly capabilities: DriverCapabilities;
  /** Deliver text into the agent's session, starting a turn. */
  send(text: string): Promise<void>;
  /**
   * Open a new conversation in the agent's app and start its first turn with `text`. The driver calls
   * ctx.setSession(id) as soon as it knows the id, before the turn can end, and watches that conversation from then on.
   */
  openConversation?(o: NewConversation): Promise<void>;
  /** The folder a conversation works in, if the app records one. */
  folderOf?(session: string): Promise<string | undefined>;
  /** The app has a conversation with this id (e.g. one the user opened by hand). Best effort. */
  hasConversation?(session: string): Promise<boolean>;
  /** Conversations with a turn running right now, newest activity first. Best effort. */
  runningConversations?(): Promise<string[]>;
  start?(): void;
  stop?(): void | Promise<void>;
}

export type DriverFactory = (ctx: DriverContext) => Driver;
