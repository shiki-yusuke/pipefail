import { basename } from "node:path";
import { isPassClaim } from "./claims.js";
import { type OutputVerdict, judgeRuns, stripAnsi } from "./output/parse.js";
import { type CheckKind, type CheckRun, analyzeCommand, doubtedKinds } from "./shell/analyze.js";
import { parseLine, readLines } from "./transcript/claude.js";
import { type DiscoverOptions, type TranscriptFile, discover } from "./transcript/discover.js";

export const KINDS: readonly CheckKind[] = ["test", "typecheck", "lint", "build"];

export interface SilentFailure {
  date: string | null;
  project: string;
  kind: CheckKind;
  command: string;
  summary: string | null;
  claimed_pass: boolean;
}

/** Longer commands are generated data rather than something typed; following them can take seconds. */
export const MAX_COMMAND = 65_536;

export interface Counts {
  skipped_lines: number;
  shell_commands: number;
  /** Shell commands too long to analyse. */
  skipped_commands: number;
  check_runs: {
    total: number;
    by_kind: Record<CheckKind, number>;
    no_result: number;
    seen: { total: number; failed: number };
    printed: { total: number };
    /** Marked `# pipefail: ok`, whatever happened to the exit code. */
    opted_out: { total: number };
    lost: {
      total: number;
      by_mask: Record<string, number>;
      output_pass: number;
      output_unknown: number;
      output_fail: number;
      silent_failures: number;
      fail_then_claimed_pass: number;
    };
  };
}

export interface TranscriptResult extends Counts {
  silentFailures: SilentFailure[];
}

export interface ScanResult extends TranscriptResult {
  window: { days: number | null; all: boolean };
  transcripts: number;
  sessions: number;
  /** Transcripts that could not be read. */
  skipped_files: number;
  /** Per transcript, in the order they were read. */
  files: Array<{ file: TranscriptFile; result: TranscriptResult }>;
}

function emptyCounts(): Counts {
  return {
    skipped_lines: 0,
    shell_commands: 0,
    skipped_commands: 0,
    check_runs: {
      total: 0,
      by_kind: { test: 0, typecheck: 0, lint: 0, build: 0 },
      no_result: 0,
      seen: { total: 0, failed: 0 },
      printed: { total: 0 },
      opted_out: { total: 0 },
      lost: {
        total: 0,
        by_mask: {},
        output_pass: 0,
        output_unknown: 0,
        output_fail: 0,
        silent_failures: 0,
        fail_then_claimed_pass: 0,
      },
    },
  };
}

/** Add every number of `from` to `into`, recursively. */
function addCounts<T extends object>(into: T, from: T): void {
  const target = into as Record<string, unknown>;
  for (const [key, value] of Object.entries(from)) {
    if (typeof value === "number") target[key] = ((target[key] as number | undefined) ?? 0) + value;
    else addCounts(target[key] as object, value as object);
  }
}

/** The command names a report may contain. The name of a private script says something about its owner. */
const PUBLIC_NAMES = new Set([
  "tail", "head", "grep", "egrep", "fgrep", "rg", "tee", "cat", "wc", "sort", "uniq", "cut", "sed", "awk", "tr",
  "xargs", "less", "jq", "echo", "printf", "true", ":", "exit",
]);

/** `pipe:tail`, `sequence:other`, `background:&` */
export function maskKey(run: CheckRun): string {
  const { type, by } = run.mask!;
  return `${type}:${type === "background" || PUBLIC_NAMES.has(by) ? by : "other"}`;
}

/**
 * A printed PIPESTATUS counts only when a number did appear: the bash spelling is empty in zsh.
 * A detached command wrote its output to a file, not to the transcript, so there the echo is taken on trust.
 */
function isPrinted(run: CheckRun, output: string, detached: boolean): boolean {
  if (!run.exitPrinted) return false;
  return !run.statusEcho || detached || run.statusEcho.some((re) => re.test(stripAnsi(output)));
}

/** The harness answered before the command ended: the result holds no output to read. */
const DETACHED =
  /^Command (?:running in background with ID:|was moved to the background|did not complete within its \S+ timeout and was moved to)/;

function hasDetachedNotice(output: string): boolean {
  const text = output.trim();
  const firstBreak = text.indexOf("\n");
  if (firstBreak === -1) return DETACHED.test(text);
  return DETACHED.test(text.slice(0, firstBreak)) || DETACHED.test(text.slice(text.lastIndexOf("\n") + 1).trimStart());
}

/** The harness answered, but the command never ran: rejected by the user, a rule or a hook. */
const NOT_EXECUTED =
  /^\s*(?:The user doesn['’]t want to (?:proceed|take this action)|Permission (?:to use|for) |\[Request interrupted by user for tool use\]|<tool_use_error>|(?:Error: )?PreToolUse:|Hook PreToolUse|(?:.{0,200}\n?)?pipefail: the exit code of `)/;

interface PendingCommand {
  command: string;
  runs: CheckRun[];
  position: number;
  background?: true;
  timestamp?: string;
  cwd?: string;
}

interface ExecutedRun {
  kind: CheckKind;
  start: number;
  end: number;
  silent?: SilentFailure;
}

/**
 * Scan one transcript. `seen` holds the tool call ids counted so far: resuming a
 * session copies its history into a new file, and that history must not count twice.
 */
export async function scanTranscript(file: TranscriptFile, seen: Set<string> = new Set()): Promise<TranscriptResult> {
  const counts = emptyCounts();
  const checks = counts.check_runs;
  const pending = new Map<string, PendingCommand>();
  const executed: ExecutedRun[] = [];
  /** Position of the last command that was meant to run a check of each kind. */
  const lastCall = new Map<CheckKind, number>();
  /** Doubtful commands that attempted a check. None is counted, but one that ran ends a claim window. */
  const doubted = new Map<string, { kinds: CheckKind[]; start: number }>();
  const attempts: Array<{ kind: CheckKind; start: number }> = [];
  const claims: Array<{ position: number; kinds: CheckKind[] }> = [];
  let position = 0;

  const finish = (call: PendingCommand, isError: boolean, text: string): void => {
    const verdicts: OutputVerdict[] = judgeRuns(call.runs, text);
    const detached = call.background === true || hasDetachedNotice(text);
    call.runs.forEach((run, i) => {
      const { verdict, summary } = verdicts[i]!;
      const record: ExecutedRun = { kind: run.kind, start: call.position, end: position };
      executed.push(record);
      checks.total++;
      checks.by_kind[run.kind]++;
      if (run.optedOut) {
        checks.opted_out.total++;
        return;
      }
      if (run.mask === null) {
        checks.seen.total++;
        // With several checks in one command, the error does not say which of them failed.
        if (isError && call.runs.length === 1) checks.seen.failed++;
        return;
      }
      if (isPrinted(run, text, detached)) {
        checks.printed.total++;
        return;
      }
      checks.lost.total++;
      checks.lost[`output_${verdict}`]++;
      const key = maskKey(run);
      checks.lost.by_mask[key] = (checks.lost.by_mask[key] ?? 0) + 1;
      if (verdict !== "fail" || isError) return;
      checks.lost.silent_failures++;
      record.silent = {
        date: call.timestamp ?? null,
        project: call.cwd ? basename(call.cwd) : file.project,
        kind: run.kind,
        command: call.command,
        summary: summary ?? null,
        claimed_pass: false,
      };
    });
  };

  for await (const line of readLines(file.path)) {
    if (line.trim() === "") continue;
    const events = parseLine(line);
    if (!events) {
      counts.skipped_lines++;
      continue;
    }
    for (const event of events) {
      position++;
      if (event.type === "text") {
        const kinds = KINDS.filter((kind) => isPassClaim(event.text, kind));
        if (kinds.length > 0) claims.push({ position, kinds });
      } else if (event.type === "shell") {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        counts.shell_commands++;
        if (event.command.length > MAX_COMMAND) {
          counts.skipped_commands++;
          continue;
        }
        const runs = analyzeCommand(event.command);
        if (runs.length > 0) {
          for (const run of runs) lastCall.set(run.kind, position);
          pending.set(event.id, { ...event, runs, position });
        } else {
          const kinds = doubtedKinds(event.command);
          for (const kind of kinds) lastCall.set(kind, position);
          if (kinds.length > 0) doubted.set(event.id, { kinds, start: position });
        }
      } else {
        if (event.isError && NOT_EXECUTED.test(event.text)) continue;
        const attempt = doubted.get(event.id);
        if (attempt) {
          doubted.delete(event.id);
          for (const kind of attempt.kinds) attempts.push({ kind, start: attempt.start });
          continue;
        }
        const call = pending.get(event.id);
        if (!call) continue;
        pending.delete(event.id);
        finish(call, event.isError, event.text);
      }
    }
  }
  for (const call of pending.values()) checks.no_result += call.runs.length;

  const silentFailures: SilentFailure[] = [];
  for (const run of executed) {
    if (!run.silent) continue;
    const until = Math.min(
      ...[...executed, ...attempts].filter((r) => r.kind === run.kind && r.start > run.end).map((r) => r.start),
    );
    // A later attempt at the same kind ends the window. A claim before it may only have announced it.
    const from = Math.max(run.end, lastCall.get(run.kind)!);
    run.silent.claimed_pass = claims.some((c) => c.position > from && c.position < until && c.kinds.includes(run.kind));
    if (run.silent.claimed_pass) checks.lost.fail_then_claimed_pass++;
    silentFailures.push(run.silent);
  }
  return { ...counts, silentFailures };
}

/** Undefined when the transcript directory does not exist. */
export async function scan(options: DiscoverOptions): Promise<ScanResult | undefined> {
  const found = discover(options);
  if (!found) return undefined;
  const result = emptyResult(options.days);
  const seen = new Set<string>();
  for (const file of found) {
    let one: TranscriptResult;
    try {
      one = await scanTranscript(file, seen);
    } catch {
      result.skipped_files++; // unreadable, or removed while scanning
      continue;
    }
    result.transcripts++;
    if (file.isSession) result.sessions++;
    result.skipped_lines += one.skipped_lines;
    result.shell_commands += one.shell_commands;
    result.skipped_commands += one.skipped_commands;
    addCounts(result.check_runs, one.check_runs);
    result.silentFailures.push(...one.silentFailures);
    result.files.push({ file, result: one });
  }
  result.silentFailures.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return result;
}

export function emptyResult(days: number | null): ScanResult {
  return {
    window: { days, all: days === null },
    transcripts: 0,
    sessions: 0,
    skipped_files: 0,
    ...emptyCounts(),
    silentFailures: [],
    files: [],
  };
}
