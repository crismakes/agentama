import { antigravity } from "./antigravity.js";
import { codexDesktop } from "./codex-desktop.js";
import { exec } from "./exec.js";
import { human, manual, pull } from "./simple.js";
import type { DriverFactory } from "./types.js";

export const builtinDrivers: Record<string, DriverFactory> = {
  human,
  pull,
  manual,
  exec,
  "codex-desktop": codexDesktop,
  antigravity,
};

export type { Driver, DriverContext, DriverFactory, DriverCapabilities, TurnResult } from "./types.js";
