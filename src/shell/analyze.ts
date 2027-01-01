import { type CheckKind, classifySegment } from "./classify.js";
import { hasDoubtfulOptions } from "./doubt.js";
import { expandableText } from "./scanner.js";
import { commentsOf, splitCommand } from "./split.js";
import { type StatusSource, echoPatterns, isDiscarded, readsStatus } from "./status.js";
import { type Command, type Group, type Leaf, type List, type Pipeline, commandWord, parseTree } from "./tree.js";
import { shellWords } from "./words.js";

export type { CheckKind } from "./classify.js";
export type MaskType = "pipe" | "or" | "sequence" | "background";

export interface Mask {
  type: MaskType;
  /** First word of what hides the status: `tail`, `grep`, `echo`, `true`, ... */
  by: string;
}

export interface CheckRun {
  kind: CheckKind;
  tool: string;
  segment: string;
  mask: null | Mask;
  /** The harness does not get the status, but the command prints it, or prints that the check failed. */
  exitPrinted: boolean;
  /** Set when the printed status is a PIPESTATUS: one of these has to match the output to confirm it. */
  statusEcho?: RegExp[];
  /** The command carries the comment `# pipefail: ok`. */
  optedOut?: true;
}

const OPT_OUT = /#\s*pipefail:\s*ok\b/;

/** The exit code did not reach the harness, nothing printed it, and the command was not opted out. */
export function isLost(run: CheckRun): boolean {
  return run.mask !== null && !run.exitPrinted && !run.optedOut;
}

interface ShellOptions {
  pipefail: boolean;
  errexit: boolean;
}

/** The group whose list a command belongs to, or null at the top level. */
const groupAround = (command: Command): Group | null => command.parent.parent.parent.parent;

/** Every list that contains `command`, directly or through groups. */
function enclosingLists(command: Command): Set<List> {
  const lists = new Set<List>();
  for (let c: Command | null = command; c; c = groupAround(c)) lists.add(c.parent.parent.parent);
  return lists;
}

/** `cd app && set -o pipefail && check | tail`: the check runs only when the `set` before it did. */
function guards(setter: Leaf, leaf: Leaf): boolean {
  const chain = setter.parent.parent;
  const from = chain.parts.findIndex((part) => part.pipeline === setter.parent);
  for (let c: Command | null = leaf; c; c = groupAround(c)) {
    if (c.parent.parent !== chain) continue;
    const to = chain.parts.findIndex((part) => part.pipeline === c.parent);
    return to > from && chain.parts.slice(from, to + 1).every((part) => part.op === "&&");
  }
  return false;
}

/**
 * Whether a `set` still holds for `leaf`: it was not run in a subshell, nor behind `&&` or `||`,
 * unless the same `&&` chain leads from it to the check.
 */
function reaches(setter: Leaf, leaf: Leaf, lists: Set<List>): boolean {
  for (let c: Command | null = setter; c; c = groupAround(c)) {
    const andOr = c.parent.parent;
    if (andOr.parts[0]!.pipeline !== c.parent) return c === setter && guards(setter, leaf);
    if (lists.has(andOr.parent)) return true;
    if (andOr.parent.parent?.type === "(") return false;
  }
  return true;
}

/** Shell options switched on by the commands before `leaf`. */
function optionsBefore(leaves: Leaf[], leaf: Leaf): ShellOptions {
  const options: ShellOptions = { pipefail: false, errexit: false };
  let lists: Set<List> | undefined;
  for (const setter of leaves) {
    if (setter.order >= leaf.order) break;
    if (!/^(?:set|setopt|unsetopt)\s/.test(setter.text)) continue;
    lists ??= enclosingLists(leaf);
    if (!reaches(setter, leaf, lists)) continue;
    const [head, ...args] = shellWords(setter.text);
    if (head !== "set") {
      for (const a of args) {
        const name = a.toLowerCase().replace(/_/g, "");
        if (name === "pipefail" || name === "errexit") options[name] = head === "setopt";
      }
      continue;
    }
    for (let i = 0; i < args.length; i++) {
      const m = /^([-+])([A-Za-z]+)$/.exec(args[i]!);
      if (!m) continue;
      const on = m[1] === "-";
      if (m[2]!.includes("e")) options.errexit = on;
      if (m[2]!.includes("o")) {
        const name = args[++i];
        if (name === "pipefail" || name === "errexit") options[name] = on;
      }
    }
  }
  return options;
}

const ASSIGNS = /^(?:(?:local|export|declare|typeset|readonly)\s+(?:-\w+\s+)*)?([A-Za-z_]\w*)=/;
const CONSUMES = /^(?:exit|return|test|\[\[?|case)(?=\s)|^\(\(/;

const assignedName = (command: Command): string | undefined =>
  command.kind === "cmd" ? ASSIGNS.exec(command.text)?.[1] : undefined;

/** How a status is used: handed to `exit`, tested by a condition, or only printed. */
type StatusUse =
  | { how: "exit"; leaf: Leaf }
  | { how: "tested" }
  | { how: "printed"; echoes?: RegExp[] };

/** The commands of a pipeline that run first, and so still see the status of what ran before it. */
function firstLeaves(leaves: Leaf[], pipeline: Pipeline): Leaf[] {
  return pipeline.commands.flatMap((c) => {
    if (c.kind === "cmd") return [c];
    return c.type !== "func" && c.first < c.last ? [leaves[c.first]!] : [];
  });
}

/**
 * How the status is used by `reader`, the pipeline that runs right after the check.
 * `$?` and PIPESTATUS are gone one command later; a variable (`rc=$?`) is followed
 * until something else is assigned to it.
 */
function statusUse(leaves: Leaf[], reader: Pipeline | undefined, source: StatusSource): StatusUse | undefined {
  if (!reader) return undefined;
  /** Name -> whether the value came from PIPESTATUS. */
  const variables = new Map<string, boolean>();
  const echoes: RegExp[] = [];
  let printed = false;
  let certain = false; // printed from `$?`, which needs no confirmation

  const visit = (leaf: Leaf, fromPipe: boolean, reference: number | string): StatusUse | undefined => {
    const name = assignedName(leaf);
    if (name) variables.set(name, fromPipe);
    else if (/^(?:exit|return)\s/.test(leaf.text)) return { how: "exit", leaf };
    else if (CONSUMES.test(leaf.text)) return { how: "tested" };
    else if (!isDiscarded(leaf.text)) {
      printed = true;
      if (fromPipe) echoes.push(...echoPatterns(leaf.text, reference));
      else certain = true;
    }
    return undefined;
  };

  const first = firstLeaves(leaves, reader);
  for (const leaf of first) {
    const read = readsStatus(leaf.text, source);
    const use = read && visit(leaf, read === "pipestatus", source.stage);
    if (use) return use;
  }
  if (variables.size > 0) {
    const origin = first.at(-1)!;
    const lists = enclosingLists(origin);
    for (const leaf of leaves.slice(origin.order + 1)) {
      const value = expandableText(leaf.text).replace(ASSIGNS, "");
      const bare = CONSUMES.test(leaf.text) || value.includes("(("); // names need no `$` there
      const known = [...variables.keys()];
      const name = known.find((v) => new RegExp(bare ? `\\b${v}\\b` : `\\$\\{?${v}\\b`).test(value));
      if (name !== undefined) {
        const use = visit(leaf, variables.get(name)!, name);
        if (use) return use;
        continue;
      }
      const overwritten = assignedName(leaf);
      const andOr = leaf.parent.parent;
      const always = andOr.parts[0]!.pipeline === leaf.parent && lists.has(andOr.parent);
      if (overwritten && always) variables.delete(overwritten);
    }
  }
  if (!printed) return undefined;
  return certain ? { how: "printed" } : { how: "printed", echoes };
}

/** What happens after `check || fallback`: the shell exits, the chain still fails, or neither. */
function fallbackEffect(pipeline: Pipeline): "exits" | "fails" | "hides" {
  if (pipeline.commands.length !== 1) return "hides";
  const command = pipeline.commands[0]!;
  if (command.kind === "cmd") {
    const [head, arg] = shellWords(command.text);
    if (head === "false") return "fails";
    if (head !== "exit" && head !== "return") return "hides";
    return arg !== undefined && /^0+$/.test(arg) ? "hides" : "exits";
  }
  if (command.type !== "(" && command.type !== "{") return "hides";
  const last = command.lists[0]?.items.at(-1)?.andOr.parts.at(-1)?.pipeline;
  const effect = last ? fallbackEffect(last) : "hides";
  return command.type === "(" && effect === "exits" ? "fails" : effect;
}

/** `|| echo "tests failed"`: the failure is visible as text. */
function saysSomething(command: Command): boolean {
  if (command.kind === "cmd") {
    const [head, ...args] = shellWords(command.text);
    return (head === "echo" || head === "printf") && args.some((a) => a.trim() !== "") && !isDiscarded(command.text);
  }
  if (command.type !== "(" && command.type !== "{") return false;
  return command.lists.some((l) => l.items.some((i) => saysSomething(i.andOr.parts[0]!.pipeline.commands[0]!)));
}

/** Leaving the shell early still only leaves the innermost subshell or pipeline stage. */
function enclosingSubshell(command: Command): Group | null {
  let group = groupAround(command);
  while (group && group.type !== "(" && group.parent.commands.length === 1) group = groupAround(group);
  return group;
}

/** The pipeline that runs right after `pipeline` when its last stage succeeds. */
function nextPipeline(pipeline: Pipeline): Pipeline | undefined {
  const andOr = pipeline.parent;
  const at = andOr.parts.findIndex((p) => p.pipeline === pipeline);
  const chained = andOr.parts.slice(at + 1).find((p) => p.op === "&&");
  if (chained) return chained.pipeline;
  const { items } = andOr.parent;
  const index = items.findIndex((item) => item.andOr === andOr);
  return items[index]!.sep === "&" ? undefined : items[index + 1]?.andOr.parts[0]!.pipeline;
}

const SAVES_JOB = /^(?:(?:local|export)\s+)?([A-Za-z_]\w*)="?\$(?:!|\{!\})"?$/;

/**
 * The `wait` that returns the status of the background job at `index`: `wait $!` before
 * another job starts, or `wait $pid` when `pid=$!` comes right after the `&`.
 */
function waitFor(list: List, index: number): Leaf | undefined {
  const later = list.items.slice(index + 1);
  const next = later[0]?.andOr.parts[0]!.pipeline.commands[0];
  let saved = next?.kind === "cmd" ? SAVES_JOB.exec(next.text)?.[1] : undefined;
  let latest = true;
  for (const { andOr, sep } of later) {
    for (const { pipeline } of andOr.parts) {
      const command = pipeline.commands[0]!;
      if (pipeline.commands.length !== 1 || command.kind !== "cmd") continue;
      if (command !== next && saved !== undefined && assignedName(command) === saved) saved = undefined;
      const [head, ...args] = shellWords(command.text);
      if (head !== "wait" || args.length === 0 || args[0]!.startsWith("-") || sep === "&") continue;
      const job = args.at(-1)!; // `wait a b` returns the status of b
      if (latest && (job === "$!" || job === "${!}")) return command;
      if (saved !== undefined && (job === `$${saved}` || job === `\${${saved}}`)) return command;
    }
    if (sep === "&") latest = false;
  }
  return undefined;
}

interface Fate {
  mask: Mask | null;
  printed: boolean;
  echoes?: RegExp[];
  /** For a pipe mask: the pipeline stage whose status is dropped. */
  stage?: Command;
}

const SEEN: Fate = { mask: null, printed: false };

function hidden(type: MaskType, by: string, use: StatusUse | undefined): Fate {
  if (use?.how !== "printed") return { mask: { type, by }, printed: false };
  return { mask: { type, by }, printed: true, ...(use.echoes && { echoes: use.echoes }) };
}

/** Follow a failing `leaf` outwards and report the first construct that swallows its status. */
function follow(leaves: Leaf[], leaf: Leaf): Fate {
  let options = optionsBefore(leaves, leaf);
  let node: Command | null = leaf;
  /** Continue from `exit $rc`, which now carries the status. */
  const leaveFrom = (exit: Leaf): Group | null => {
    options = optionsBefore(leaves, exit);
    return enclosingSubshell(exit);
  };

  climb: while (node) {
    const pipeline: Pipeline = node.parent;
    const stage = pipeline.commands.indexOf(node);
    const next = pipeline.commands[stage + 1];
    if (next && !options.pipefail) {
      const use = statusUse(leaves, nextPipeline(pipeline), { stage, dollar: false });
      if (use?.how === "tested") return SEEN;
      if (use?.how === "exit") {
        node = leaveFrom(use.leaf);
        continue;
      }
      return { ...hidden("pipe", commandWord(next), use), stage: node };
    }

    const andOr = pipeline.parent;
    const at = andOr.parts.findIndex((p) => p.pipeline === pipeline);
    for (const { op, pipeline: fallback } of andOr.parts.slice(at + 1)) {
      if (op !== "||") continue; // `&&` skips its right side after a failure
      const effect = fallbackEffect(fallback);
      if (effect === "fails") continue;
      if (effect === "exits") {
        node = enclosingSubshell(node);
        continue climb;
      }
      const use = statusUse(leaves, fallback, { stage, dollar: true });
      if (use?.how === "tested") return SEEN;
      if (use?.how === "exit") {
        node = leaveFrom(use.leaf);
        continue climb;
      }
      const first = fallback.commands[0]!;
      return hidden("or", commandWord(first), saysSomething(first) ? { how: "printed" } : use);
    }

    const list = andOr.parent;
    const index = list.items.findIndex((item) => item.andOr === andOr);
    if (list.items[index]!.sep === "&") {
      const wait = waitFor(list, index);
      const fate = wait && follow(leaves, wait);
      if (fate?.mask === null) return SEEN;
      return hidden("background", "&", fate?.printed ? { how: "printed" } : undefined);
    }
    const later = list.items
      .slice(index + 1)
      .map((item) => item.andOr.parts[0]!.pipeline.commands[0]!)
      .find((c) => !(c.kind === "group" && c.type === "func"));
    if (later) {
      if (options.errexit) {
        node = enclosingSubshell(node);
        continue;
      }
      // `$?` after `a && b` is the status of whichever ran last, so a failing `a` counts too.
      const use = statusUse(leaves, list.items[index + 1]!.andOr.parts[0]!.pipeline, { stage, dollar: true });
      if (use?.how === "tested") return SEEN;
      if (use?.how === "exit") {
        node = leaveFrom(use.leaf);
        continue;
      }
      return hidden("sequence", commandWord(later), use);
    }
    node = list.parent;
  }
  return SEEN;
}

export interface TracedRun {
  run: CheckRun;
  leaf: Leaf;
  /** For a pipe mask: the pipeline stage whose status is dropped. */
  stage?: Command;
}

/** The check runs of a command with their place in its syntax tree. */
export function traceRuns(command: string): { leaves: Leaf[]; traced: TracedRun[] } {
  const tree = parseTree(splitCommand(command));
  const { leaves } = tree;
  return { leaves, traced: hasDoubtfulOptions(tree, command) ? [] : traceLeaves(command, leaves) };
}

function traceLeaves(command: string, leaves: Leaf[]): TracedRun[] {
  const optedOut = OPT_OUT.test(command) && commentsOf(command).some((c) => OPT_OUT.test(c));
  const traced: TracedRun[] = [];
  for (const leaf of leaves) {
    const found = leaf.skip ? undefined : classifySegment(leaf.text);
    if (!found) continue;
    const { mask, printed, echoes, stage } = follow(leaves, leaf);
    const run: CheckRun = {
      kind: found.kind,
      tool: found.tool,
      segment: leaf.text,
      mask,
      exitPrinted: printed,
      ...(echoes && { statusEcho: echoes }),
      ...(optedOut && { optedOut }),
    };
    traced.push({ run, leaf, ...(stage && { stage }) });
  }
  return traced;
}

/** Every test, typecheck, lint or build run in a command, with what hides its exit code. */
export function analyzeCommand(command: string): CheckRun[] {
  try {
    return traceRuns(command).traced.map((t) => t.run);
  } catch (error) {
    if (error instanceof RangeError) return []; // nested too deeply to follow: not a real command line
    throw error;
  }
}

/** Kinds of checks a doubtful command attempted, for attributing claims in a transcript. */
export function doubtedKinds(command: string): CheckKind[] {
  try {
    const tree = parseTree(splitCommand(command));
    if (!hasDoubtfulOptions(tree, command)) return [];
    return [...new Set(traceLeaves(command, tree.leaves).map(({ run }) => run.kind))];
  } catch (error) {
    if (error instanceof RangeError) return [];
    throw error;
  }
}
