import { type CheckRun, analyzeCommand, isLost, traceRuns } from "./analyze.js";
import { classifySegment } from "./classify.js";
import { stripHeredocs } from "./heredoc.js";
import { skipOpaque } from "./scanner.js";
import { joinLines, splitCommand } from "./split.js";
import type { Command, Pipeline } from "./tree.js";
import { baseName, isAssignment, shellWords } from "./words.js";

const PLAIN_FILTERS = new Set(["cat", "sort", "uniq", "wc", "cut", "tr", "nl", "column", "fold"]);
const FILTERS = new Set([
  ...PLAIN_FILTERS, "tail", "tee", "sed", "head", "grep", "egrep", "fgrep", "rg", "awk", "less", "more",
]);
const PROGRAMS = new Set([
  "npm", "npx", "pnpm", "pnpx", "yarn", "bun", "bunx", "node", "tsx", "deno", "vitest", "jest", "mocha",
  "playwright", "tsc", "vue-tsc", "eslint", "oxlint", "biome", "prettier", "turbo", "nx", "python", "python3",
  "pytest", "tox", "uv", "uvx", "poetry", "pip", "mypy", "pyright", "flake8", "ruff", "go", "golangci-lint",
  "cargo", "make", "just", "dotnet", "mvn", "gradle", "bundle", "rspec", "rubocop", "shellcheck",
  "env", "timeout", "gtimeout", "git", "ls", "cat", "cp", "mv", "rm", "mkdir", "touch", "ps", "date", "sleep", "grep",
]);

// Only words that a shell leaves as they are. A variable, a brace or a glob can turn into the name of
// a check, and the splitter does not read `\;#` or `[[ # ...` the way a shell does.
// Each word part has a distinct opening character, so there is one way to match a long word.
const WORD = String.raw`(?:[A-Za-z0-9_./:@%+=,-]|'[^']*'|"(?:[^"\\$\x60]|\\[^\n])*")+`;
const REDIRECT = String.raw`(?:[0-9]?>&[0-9]|(?:[0-9]?(?:>>?|<)|&>>?)[ \t]*${WORD})`;
const TOKEN = `(?:${REDIRECT}|${WORD})`;
const SIMPLE_SEGMENT = new RegExp(String.raw`^${TOKEN}(?:[ \t]+${TOKEN})*$`);

/** Read raw words until the first one that is not an assignment. */
function simpleName(text: string): string {
  const words = new RegExp(String.raw`(${WORD})(?:[ \t]+|$)`, "y");
  for (let match = words.exec(text); match !== null; match = words.exec(text)) {
    const word = match[1]!;
    if (!isAssignment(word)) return word;
  }
  return "";
}

/** `sort -c` and `sort --check` exit 1 when the input is not sorted. GNU also takes `--ch`. */
function checksOrder(text: string): boolean {
  const { name, args } = nameAndArgs(text);
  return name === "sort" && args.some((a) => /^(?:-\w*[cC]|--ch)/.test(a));
}

/**
 * Only the final && chain passes a failure on, so nothing that could be a check comes before it.
 * Inside it, a pipe can hide the status of its first command, so that has to be a recognised check.
 * Programs and filters run as external processes: they cannot exit the shell or change rc.
 */
function isSimple(command: string): boolean {
  if (/[^\S \t\n]/.test(command)) return false;
  // The only openers the scanner recurses into. Without them, no input is nested too deep to scan:
  // an error here would make the hook let through a command that the analysis blocks.
  if (/[$<>][({]|<</.test(command.replaceAll("\\\n", ""))) return false;
  // Joined first, as a shell does: a `|` at the end of a continued line and one on the next are `||`.
  const segments = splitCommand(joinLines(command));
  if (segments.length === 0) return false;
  const last = segments.length - 1;
  const finalChain = segments.findLastIndex(({ next }, i) => i < last && (next === ";" || next === "\n")) + 1;
  return segments.every(({ text, next }, i) => {
    if (next !== ";" && next !== "\n" && (i === last ? next !== "" : next !== "|" && next !== "&&")) return false;
    if (!SIMPLE_SEGMENT.test(text)) return false;
    const name = simpleName(text);
    if (!/^[A-Za-z0-9_.\/@+-]+$/.test(name)) return false;
    const builtin = ["cd", "echo", "pwd"].includes(name);
    if (segments[i - 1]?.next === "|") {
      return i >= finalChain && FILTERS.has(baseName(name)) && !checksOrder(text);
    }
    if (i < finalChain) return builtin;
    if (next === "|" && classifySegment(text) === undefined) return false;
    return builtin || name.includes("/") || PROGRAMS.has(name);
  });
}

/** The name and arguments of a simple command, without leading assignments. */
function nameAndArgs(text: string): { name: string; args: string[] } {
  const words = shellWords(text);
  while (words.length > 0 && isAssignment(words[0]!)) words.shift();
  return { name: baseName(words[0] ?? ""), args: words.slice(1) };
}

const keepsWaiting = (args: string[]): boolean => args.some((a) => /^-\w*[fF]/.test(a) || a.startsWith("--follow"));

/** `sed 5q`, `sed '/x/Q'`. A script in a file (`-f`) cannot be checked, so it counts too. */
const mayQuit = (a: string): boolean =>
  /^(?:-\w*f|--file)/.test(a) || (!a.startsWith("--") && /(^|[^A-Za-z\\])[qQ]\s*\d*\s*(;|\}|$)/m.test(a));

/**
 * Filters that read all of their input and exit 0. Only these are safe behind a check
 * under `pipefail`. Others change the result of a passing run: `grep` exits 1 when
 * nothing matches, and `head` stops early, which kills the check with SIGPIPE.
 */
function passesThrough(command: Command): boolean {
  if (command.kind !== "cmd") return false;
  const { name, args } = nameAndArgs(command.text);
  if (name === "tail") return !keepsWaiting(args);
  if (name === "tee") return !/[<>]\(/.test(command.text);
  if (name === "sed") return !args.some(mayQuit);
  return PLAIN_FILTERS.has(name);
}

/** Every pipeline stage that `command` is part of, from the inside out. */
function* stagesAround(command: Command): Generator<{ pipeline: Pipeline; stage: number }> {
  for (let c: Command | null = command; c; c = c.parent.parent.parent.parent) {
    yield { pipeline: c.parent, stage: c.parent.commands.indexOf(c) };
  }
}

/** `set -o pipefail; <command>`, when no pipeline in the command changes its meaning under it. */
function withPipefail(command: string): string | undefined {
  const { leaves, traced } = traceRuns(command);
  const checkAt = new Map<Pipeline, number>();
  for (const { leaf } of traced) {
    for (const { pipeline, stage } of stagesAround(leaf)) {
      checkAt.set(pipeline, Math.min(stage, checkAt.get(pipeline) ?? stage));
    }
  }
  // pipefail applies to every pipeline in the command, not only the check's own.
  for (const leaf of leaves) {
    for (const { pipeline, stage } of stagesAround(leaf)) {
      if (stage > (checkAt.get(pipeline) ?? 0) && !passesThrough(pipeline.commands[stage]!)) return undefined;
    }
  }
  return `set -o pipefail; ${command}`;
}

/** The text with quoted and nested parts blanked out, at the same length. */
function blankOpaque(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; ) {
    const end = skipOpaque(s, i);
    out += end > i ? "x".repeat(end - i) : s[i];
    i = Math.max(end, i + 1);
  }
  return out;
}

/** `npm test 2>&1` -> `npm test > "$L" 2>&1`. Undefined when its output already goes somewhere else. */
function intoLog(stage: Command, text: string): string | undefined {
  const merged = stage.kind === "cmd" ? /\s*2>&1(?=\s|$)/g : /\s*2>&1\s*$/g;
  let kept = "";
  let from = 0;
  for (const m of blankOpaque(text).matchAll(merged)) {
    kept += text.slice(from, m.index);
    from = m.index! + m[0].length;
  }
  kept += text.slice(from);
  if (stage.kind === "group") return `${kept} > "$L" 2>&1`;
  const visible = blankOpaque(kept);
  const others = visible.replace(/(^|\s)2>>?\s*(?:&\d|[^\s&]+)/g, "$1");
  if (others.includes(">")) return undefined;
  return `${kept} > "$L"${others === visible ? " 2>&1" : ""}`;
}

/** Write the output to a file, read it back through the filters, then return the check's status. */
function withLog(original: string): string | undefined {
  const command = joinLines(original);
  if (stripHeredocs(command) !== command) return undefined; // the positions would be off
  const stages = new Map<Pipeline, Command>();
  for (const { run, stage } of traceRuns(command).traced) {
    if (stage && isLost(run)) stages.set(stage.parent, stage);
  }
  let fixed = command;
  let limit = Number.POSITIVE_INFINITY;
  const lastFirst = [...stages].sort((a, b) => b[1].start - a[1].start);
  for (const [{ commands }, stage] of lastFirst) {
    const reader = commands[commands.indexOf(stage) + 1]!;
    const start = commands[0]!.start;
    const end = commands.at(-1)!.end;
    if (end > limit) return undefined; // one pipeline inside another
    limit = start;
    if (reader.kind === "cmd") {
      const { name, args } = nameAndArgs(reader.text);
      if (name === "tail" && keepsWaiting(args)) return undefined; // on a file it would never return
    }
    const check = intoLog(stage, command.slice(stage.start, stage.end));
    if (check === undefined) return undefined;
    const read = `${command.slice(reader.start, reader.end)} < "$L"${command.slice(reader.end, end)}`;
    fixed = `${fixed.slice(0, start)}${command.slice(start, stage.start)}${check}; rc=$?; ${read}; (exit $rc)${fixed.slice(end)}`;
  }
  return `L=$(mktemp); ${fixed.trim()}`;
}

/**
 * A rewrite for a simple command that shows the same output and keeps the check's exit code.
 * Undefined for other forms or when the rewritten command would still hide a status.
 */
export function suggestFix(command: string, runs: CheckRun[]): string | undefined {
  if (!runs.some((r) => isLost(r) && r.mask!.type === "pipe")) return undefined;
  const fixed = withPipefail(command) ?? withLog(command);
  if (fixed === undefined) return undefined;
  const rewritten = analyzeCommand(fixed);
  if (rewritten.length === 0 || rewritten.some(isLost)) return undefined;
  return isSimple(command) ? fixed : undefined;
}
