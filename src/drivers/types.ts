import type { AgentConfig } from "../config.js";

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
  notify(title: string, body: string): void;
  copy(text: string): void;
  log(msg: string): void;
}

export interface Driver {
  readonly capabilities: DriverCapabilities;
  /** Deliver text into the agent's session, starting a turn. */
  send(text: string): Promise<void>;
  start?(): void;
  stop?(): void | Promise<void>;
}

export type DriverFactory = (ctx: DriverContext) => Driver;
