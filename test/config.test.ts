import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dataFile, defaultConfigPath, findConfig, loadConfig, normalizeConfig } from "../src/config.js";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const savedHome = process.env.AGENTAMA_HOME;
afterEach(() => {
  if (savedHome === undefined) delete process.env.AGENTAMA_HOME;
  else process.env.AGENTAMA_HOME = savedHome;
});

describe("config and data files", () => {
  it("keeps agentama's own config and database in its home folder", () => {
    const home = tmp("agentama-home-");
    process.env.AGENTAMA_HOME = home;
    const p = defaultConfigPath();
    expect(p).toBe(join(home, "config.yaml"));
    writeFileSync(p, "agents: {}\n");
    expect(dataFile(loadConfig(p))).toBe(join(home, "data.db"));
  });

  it("moves the files of a version before the rename to the new names, keeping their content", () => {
    const home = tmp("agentama-home-");
    process.env.AGENTAMA_HOME = home;
    writeFileSync(join(home, "agent-hub.yaml"), "port: 7421\nagents: {}\n");
    mkdirSync(join(home, ".agent-hub"));
    writeFileSync(join(home, ".agent-hub", "hub.db"), "DB");
    writeFileSync(join(home, ".agent-hub", "hub.db-wal"), "WAL");

    const p = defaultConfigPath();
    expect(readFileSync(p, "utf8")).toContain("port: 7421");
    expect(existsSync(join(home, "agent-hub.yaml"))).toBe(false);
    const db = dataFile(loadConfig(p));
    expect(db).toBe(join(home, "data.db"));
    expect(readFileSync(db, "utf8")).toBe("DB");
    expect(readFileSync(db + "-wal", "utf8")).toBe("WAL");
    expect(existsSync(join(home, ".agent-hub"))).toBe(false);
  });

  it("finds a project's agentama.yaml, or an old agent-hub.yaml, in the folder or above, with data next to it", () => {
    const proj = tmp("agentama-proj-");
    mkdirSync(join(proj, "sub"));
    writeFileSync(join(proj, "agent-hub.yaml"), "agents: {}\n");
    expect(findConfig(join(proj, "sub"))).toBe(join(proj, "agent-hub.yaml"));
    writeFileSync(join(proj, "agentama.yaml"), "agents: {}\n");
    expect(findConfig(join(proj, "sub"))).toBe(join(proj, "agentama.yaml"));
    expect(dataFile(loadConfig(join(proj, "agentama.yaml")))).toBe(join(proj, ".agentama", "data.db"));
  });

  it("uses data_dir when the config sets one", () => {
    const proj = tmp("agentama-proj-");
    writeFileSync(join(proj, "agentama.yaml"), "data_dir: ./state\nagents: {}\n");
    expect(dataFile(loadConfig(join(proj, "agentama.yaml")))).toBe(join(proj, "state", "data.db"));
  });
});

describe("language", () => {
  it("is en unless the config says zh (or a spelling of it)", () => {
    expect(normalizeConfig({}).language).toBe("en");
    expect(normalizeConfig({ language: "zh" }).language).toBe("zh");
    expect(normalizeConfig({ language: "zh-CN" }).language).toBe("zh");
    expect(normalizeConfig({ language: "中文" }).language).toBe("zh");
    expect(normalizeConfig({ language: "fr" }).language).toBe("en");
  });
});
