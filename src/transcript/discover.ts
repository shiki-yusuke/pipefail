import { type Dirent, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

export interface TranscriptFile {
  path: string;
  /** False for subagent transcripts, which live below a session's own directory. */
  isSession: boolean;
  /** Name of the project directory, as Claude Code encodes it. */
  project: string;
  mtimeMs: number;
}

export interface DiscoverOptions {
  root: string;
  /** Keep files modified within this many days; null keeps everything. */
  days: number | null;
  /** Keep projects whose directory name, directly under the root, contains this. */
  project?: string;
  now?: number;
}

export function defaultRoot(env: Record<string, string | undefined>, home: string): string {
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, "projects") : join(home, ".claude", "projects");
}

function walk(dir: string, found: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // unreadable directory: nothing to count
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, found);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path);
  }
}

/** Transcripts under `root`, oldest first. Undefined when `root` is not a directory. */
export function discover(options: DiscoverOptions): TranscriptFile[] | undefined {
  const { root, days, project, now = Date.now() } = options;
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const paths: string[] = [];
  walk(root, paths);
  const files: TranscriptFile[] = [];
  for (const path of paths) {
    const parts = relative(root, path).split(sep);
    if (project !== undefined && !(parts.length > 1 && parts[0]!.includes(project))) continue;
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat || (days !== null && stat.mtimeMs < now - days * 86_400_000)) continue;
    files.push({
      path,
      isSession: parts.length <= 2 && basename(dirname(path)) !== "subagents",
      project: parts.length > 1 ? parts[0]! : basename(root),
      mtimeMs: stat.mtimeMs,
    });
  }
  return files.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : 1));
}
