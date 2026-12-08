import type { DriverFactory } from "./types.js";

/** The human. Mentions become desktop notifications (handled by the hub). */
export const human: DriverFactory = () => ({
  capabilities: { pushes: false, detectsCompletion: false },
  async send() {},
});

/**
 * The agent pulls its own messages with the `wait` / `inbox` tools (or `agentama wait`).
 * Use for a lead you talk to directly, or any harness with no way to inject a message.
 * If a wake-worthy message sits unread, the human is notified.
 */
export const pull: DriverFactory = () => ({
  capabilities: { pushes: false, detectsCompletion: false },
  async send() {},
});

/**
 * Universal fallback: copy the message to the clipboard and ask the human to paste it into the agent.
 * The agent's turn ends when it posts a reply (or `agentama done <agent>`).
 */
export const manual: DriverFactory = (ctx) => ({
  capabilities: { pushes: true, detectsCompletion: false },
  async send(text) {
    ctx.copy(text);
    ctx.notify(`agentama → ${ctx.agentId}`, `Message for ${ctx.agentId} copied to the clipboard. Paste it into its session.`);
  },
});
