import { execFileSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** Where a conversation works: its folder, and the project and branch it belongs to. */
export interface Place {
  folder: string;
  /** The repository's name (the main checkout's, also for a worktree), else the folder's name. */
  project: string;
  /** The checked-out branch, if the folder is a git checkout on one. */
  branch: string | null;
}

const cache = new Map<string, { place: Place; at: number }>();

/** Project and branch of a folder, from git when it is a checkout. Cached for a minute (branches change). */
export function placeOf(folder: string | null | undefined, now = Date.now()): Place | null {
  if (!folder) return null;
  const hit = cache.get(folder);
  if (hit && now - hit.at < 60_000) return hit.place;
  let project = basename(folder) || folder;
  let branch: string | null = null;
  try {
    const [common, head] = execFileSync("git", ["-C", folder, "rev-parse", "--path-format=absolute", "--git-common-dir", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split("\n");
    if (common?.endsWith("/.git")) project = basename(dirname(common));
    if (head && head !== "HEAD") branch = head;
  } catch {
    // not a git checkout, or git is missing: the folder's name will do
  }
  const place = { folder, project, branch };
  cache.set(folder, { place, at: now });
  return place;
}

/**
 * The folder of the Claude Code session that wrote last, if it wrote in the last `withinMs`.
 * Claude Code cannot tell agentama which conversation calls it; the one calling is the one writing
 * its transcript (`~/.claude/projects/<folder>/<session>.jsonl`, every line has `cwd`). Best effort.
 */
export function recentClaudeCodeFolder(home = join(homedir(), ".claude"), withinMs = 10 * 60_000, now = Date.now()): string | undefined {
  const root = join(home, "projects");
  const list = (d: string) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  };
  let best: { path: string; mtime: number } | undefined;
  for (const dir of list(root)) {
    for (const f of list(join(root, dir))) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(root, dir, f);
      try {
        const mtime = statSync(path).mtimeMs;
        if (!best || mtime > best.mtime) best = { path, mtime };
      } catch {}
    }
  }
  if (!best || now - best.mtime > withinMs) return undefined;
  try {
    const fd = openSync(best.path, "r");
    try {
      const size = statSync(best.path).size;
      const len = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const all = [...buf.toString("utf8").matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)];
      return all.length ? JSON.parse(all[all.length - 1][1]) : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
