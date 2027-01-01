import { expandableText } from "./scanner.js";
import type { Command, Group, Leaf, List, Pipeline, Tree } from "./tree.js";
import { isAssignment, readShellCommand } from "./words.js";

/** Each option holds a set of values from the paths that can reach it. */
export enum Option {
  On = 1 << 0,
  Off = 1 << 1,
  Opaque = 1 << 2,
}

interface ShellOptions {
  pipefail: Option;
  errexit: Option;
}

export const OPAQUE_OPTIONS: ShellOptions = { pipefail: Option.Opaque, errexit: Option.Opaque };

type Definition = NonNullable<Group["definition"]>;
interface State extends ShellOptions {
  /** A null binding means the function may be defined differently on different paths. */
  functions: ReadonlyMap<string, Definition | null>;
  emulated?: true;
}

interface Transfers {
  returnSuccess?: State;
  returnFailure?: State;
  loopControl?: State;
  outerLoopControl?: State;
}

interface Flow extends Transfers {
  success?: State;
  failure?: State;
}

const INITIAL: State = { pipefail: Option.Off, errexit: Option.Off, functions: new Map() };

function joinOptions(a: ShellOptions, b: ShellOptions): ShellOptions {
  return {
    pipefail: a.pipefail | b.pipefail,
    errexit: a.errexit | b.errexit,
  };
}

/** Join paths that can reach the same command. Undefined means there is no such path. */
function join(a: State | undefined, b: State | undefined): State | undefined {
  if (!a || !b || a === b) return a ?? b;
  const options = joinOptions(a, b);
  const emulated = a.emulated || b.emulated;
  let functions = a.functions;
  if (functions !== b.functions) {
    const shared = new Map<string, Definition | null>();
    for (const name of new Set([...functions.keys(), ...b.functions.keys()])) {
      const left = a.functions.get(name);
      const right = b.functions.get(name);
      shared.set(name, left !== undefined && left === right ? left : null);
    }
    if (shared.size !== functions.size || [...shared].some(([name, body]) => functions.get(name) !== body)) {
      functions = shared;
    }
  }
  if (options.pipefail === a.pipefail && options.errexit === a.errexit &&
      functions === a.functions && emulated === a.emulated) return a;
  return { ...options, functions, emulated };
}

function merge(a: Flow, b: Flow): Flow {
  return {
    success: join(a.success, b.success),
    failure: join(a.failure, b.failure),
    returnSuccess: join(a.returnSuccess, b.returnSuccess),
    returnFailure: join(a.returnFailure, b.returnFailure),
    loopControl: join(a.loopControl, b.loopControl),
    outerLoopControl: join(a.outerLoopControl, b.outerLoopControl),
  };
}

const either = (state: State): Flow => ({ success: state, failure: state });
const possible = (flow: Flow): State | undefined => join(flow.success, flow.failure);
const opaqueOptions = (state: State): State => ({ ...state, ...OPAQUE_OPTIONS });

const BASH_FLAGS = /^([-+])([aefhkmnoptuvxBCEHPT]+)$/;
const BASH_OPTION_NAMES = new Set([
  "allexport", "braceexpand", "emacs", "errexit", "errtrace", "functrace", "hashall", "histexpand",
  "history", "ignoreeof", "interactive-comments", "keyword", "monitor", "noclobber", "noexec",
  "noglob", "nolog", "notify", "nounset", "onecmd", "physical", "pipefail", "posix", "privileged",
  "verbose", "vi", "xtrace",
]);
const MAY_EXPAND = /[$`*?]|\[[^\]]+\]|\{[^}]*,|^~/;
const OPTION_TEXT = /pipefail|errexit|set\s+[-+]|setopt|unsetopt|emulate/i;

function shoptOptions(args: string[], before: State): State | undefined {
  let i = 0;
  let flags = "";
  for (const arg of args) {
    if (!arg.startsWith("-") || arg === "--") break;
    if (MAY_EXPAND.test(arg)) return undefined;
    if (!/^-[opqsu]+$/.test(arg)) return before;
    flags += arg.slice(1);
    i++;
  }
  if (MAY_EXPAND.test(args[i] ?? "")) return undefined;
  if (!flags.includes("o") || (!flags.includes("s") && !flags.includes("u"))) return before;
  if (flags.includes("s") && flags.includes("u")) return before;
  if (args[i] === "--") i++;
  const after = { ...before };
  for (const name of args.slice(i)) {
    if (MAY_EXPAND.test(name)) return undefined;
    if (name === "pipefail" || name === "errexit") after[name] = flags.includes("s") ? Option.On : Option.Off;
  }
  return after;
}

/** Return the options after a readable setter; an unfamiliar argument may change either option. */
function setOptions(head: string, args: string[], before: State): State | undefined {
  if (before.emulated) return undefined;
  if (head === "shopt") return shoptOptions(args, before);
  const after = { ...before };
  if (head !== "set") {
    for (const arg of args) {
      if (MAY_EXPAND.test(arg) || arg.startsWith("-") || arg.startsWith("+")) return undefined;
      const option = arg.toLowerCase().replace(/_/g, "");
      const negated = option.startsWith("no");
      const name = negated ? option.slice(2) : option;
      if (name === "pipefail" || name === "errexit") after[name] = (head === "setopt") !== negated ? Option.On : Option.Off;
    }
    return after;
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--" || arg === "-") break;
    if (arg === "+") continue;
    const flags = BASH_FLAGS.exec(arg);
    if (!flags) {
      if (/^[-+]/.test(arg) || MAY_EXPAND.test(arg)) return undefined;
      break; // the positional parameters start here
    }
    const value = flags[1] === "-" ? Option.On : Option.Off;
    for (const flag of flags[2]!) {
      if (flag === "e") after.errexit = value;
      if (flag !== "o") continue;
      const name = args[++i];
      if (name === undefined && (arg === "-o" || arg === "+o")) return after;
      if (name === undefined || !BASH_OPTION_NAMES.has(name)) return undefined;
      if (name === "pipefail" || name === "errexit") after[name] = value;
    }
  }
  return after;
}

function withRedirection(flow: Flow, before: State, redirected: boolean): Flow {
  return redirected ? { ...flow, failure: join(before, flow.failure) } : flow;
}

/** Options in the shell that evaluates each pipeline, before any of its stages run. */
export function pipelineOptions({ root }: Tree): {
  before: Map<Pipeline, ShellOptions>;
  onFailure: Map<Pipeline, ShellOptions>;
} {
  const beforePipeline = new Map<Pipeline, ShellOptions>();
  const onFailure = new Map<Pipeline, ShellOptions>();
  const itemPipelines = new Set<Pipeline>();
  const active = new Set<Definition>();
  const workLimit = 4_096;
  let work = 0;

  const record = (map: Map<Pipeline, ShellOptions>, pipeline: Pipeline, options: ShellOptions): void => {
    const previous = map.get(pipeline);
    map.set(pipeline, previous ? joinOptions(previous, options) : { pipefail: options.pipefail, errexit: options.errexit });
  };

  const invoke = (definition: Definition, before: State): Flow => {
    if (active.has(definition)) return either(opaqueOptions(before));
    active.add(definition);
    try {
      const { returnSuccess, returnFailure, ...flow } = visitCommand(definition.body, before);
      return merge(flow, { success: returnSuccess, failure: returnFailure });
    } finally {
      active.delete(definition);
    }
  };

  const visitLeaf = ({ text }: Leaf, before: State): Flow => {
    const { words, rawWords, redirects } = readShellCommand(text);
    let at = 0;
    let negated = false;
    while (rawWords[at] === "!" || rawWords[at] === "time") {
      if (rawWords[at++] === "!") negated = !negated;
      else if (rawWords[at] === "-p") at++;
    }
    while (at < rawWords.length && isAssignment(rawWords[at]!)) at++;
    const head = words[at] ?? "";
    const args = words.slice(at + 1);

    const builtin = (name: string, parameters: string[], rawName: string): Flow => {
      if (name === "set" || name === "setopt" || name === "unsetopt" || name === "shopt") {
        const after = setOptions(name, parameters, before);
        if (after === before) return either(before);
        return after ? { success: after } : either(opaqueOptions(before));
      }
      if (name === "emulate") return either({ ...opaqueOptions(before), emulated: true });
      if (OPTION_TEXT.test(text) &&
          (name === "source" || name === "." || name === "eval" || name === "trap" || MAY_EXPAND.test(expandableText(rawName)))) {
        return either(opaqueOptions(before));
      }
      if (name === "unset" && before.functions.size > 0) {
        if (parameters.includes("-v")) return either(before);
        const functions = new Map(before.functions);
        const dynamic = parameters.some((arg) => MAY_EXPAND.test(arg));
        for (const key of functions.keys()) {
          if (dynamic || parameters.includes(key)) functions.set(key, null);
        }
        return either({ ...before, functions });
      }
      if (name === "true" || name === ":") return { success: before };
      if (name === "false") return { failure: before };
      // No new directory is needed for a plain cd to the current working directory.
      if (name === "cd" && parameters.length === 1 && parameters[0] === ".") return { success: before };
      if (name === "exit") return {};
      if (name === "return" && active.size > 0) {
        const arg = parameters[0];
        const status = arg !== undefined && /^[+-]?\d+$/.test(arg) ? Number(arg) : NaN;
        if (!Number.isSafeInteger(status)) return { returnSuccess: before, returnFailure: before };
        return status % 256 === 0 ? { returnSuccess: before } : { returnFailure: before };
      }
      if (name === "break" || name === "continue") {
        const arg = parameters[0] ?? "1";
        if (MAY_EXPAND.test(arg) || (/^\+?\d+$/.test(arg) && Number(arg) >= 2)) {
          return { outerLoopControl: opaqueOptions(before) };
        }
        return { loopControl: before };
      }
      return either(before);
    };

    const definition = before.functions.get(head);
    let flow: Flow;
    if (definition === null) flow = either(opaqueOptions(before));
    else if (definition) flow = invoke(definition, before);
    else if (head === "builtin" || head === "command") {
      let subcommand = head === "command" && args[0] === "-p" ? 1 : 0;
      if (args[subcommand] === "--") subcommand++;
      flow = head === "command" && args[subcommand] === "set"
        ? either(opaqueOptions(before))
        : builtin(args[subcommand] ?? "", args.slice(subcommand + 1), rawWords[at + 1 + subcommand] ?? "");
    } else if (isAssignment(head) && args[0] === "set") {
      flow = either(opaqueOptions(before)); // a quoted assignment-looking command name
    } else flow = builtin(head, args, rawWords[at] ?? "");

    flow = withRedirection(flow, before, redirects.length > 0);
    return negated ? { ...flow, success: flow.failure, failure: flow.success } : flow;
  };

  const visitIf = (group: Group, before: State): Flow => {
    let remaining: State | undefined = before;
    let flow: Flow = {};
    for (const branch of group.branches ?? []) {
      if (!branch.condition) return merge(flow, visitList(branch.body, remaining));
      const { success, failure, ...transfers } = visitList(branch.condition, remaining);
      flow = merge(merge(flow, transfers), visitList(branch.body, success));
      remaining = failure;
    }
    // An if with no matching branch succeeds without running a body.
    return merge(flow, { success: remaining });
  };

  const visitLoop = (group: Group, before: State): Flow => {
    if (group.emptyFor) return { success: before };
    const body = group.lists[0];
    if (!body) return either(before);
    let entry = before;
    for (;;) {
      const condition = group.condition ? visitList(group.condition, entry) : either(entry);
      const iteration = visitList(body, group.until ? condition.failure : condition.success);
      if (work > workLimit) return either(opaqueOptions(entry));
      // A break or continue may change the options before leaving or repeating the loop.
      const control = join(condition.loopControl, iteration.loopControl);
      const repeat = join(entry, join(possible(iteration), control))!;
      if (repeat === entry) {
        const finished = join(group.until ? condition.success : condition.failure, control);
        const outerLoopControl = join(condition.outerLoopControl, iteration.outerLoopControl);
        return {
          ...either(join(join(entry, finished), outerLoopControl)!),
          returnSuccess: join(condition.returnSuccess, iteration.returnSuccess),
          returnFailure: join(condition.returnFailure, iteration.returnFailure),
          outerLoopControl,
        };
      }
      entry = repeat;
    }
  };

  const visitCommand = (command: Command, before: State): Flow => {
    if (++work > workLimit) return either(opaqueOptions(before));
    if (command.kind === "cmd") return visitLeaf(command, before);
    if (command.type === "func") {
      const definition = command.definition!;
      const functions = new Map(before.functions).set(definition.name, definition);
      return { success: { ...before, functions } };
    }
    if (command.type === "case") return either(before); // case branches are outside the analysis
    if (command.type === "(" || command.type === "$(") {
      visitList(command.lists[0]!, before);
      return either(before);
    }
    let flow: Flow;
    if (command.type === "{") flow = visitList(command.lists[0]!, before);
    else if (command.type === "if") flow = visitIf(command, before);
    else flow = visitLoop(command, before);
    return withRedirection(flow, before, command.redirected === true);
  };

  const visitPipeline = (pipeline: Pipeline, before: State | undefined): Flow => {
    if (!before) return {};
    if (work > workLimit) return either(opaqueOptions(before));
    itemPipelines.add(pipeline);
    record(beforePipeline, pipeline, before);
    let flow: Flow = {};
    for (const command of pipeline.commands) {
      flow = visitCommand(command, before);
      if (work > workLimit) return flow;
    }
    if (pipeline.commands.length > 1) {
      // A shell can run the last stage in the current shell.
      flow = { ...flow, ...either(join(before, possible(flow))!) };
    }
    if (flow.failure) record(onFailure, pipeline, flow.failure);
    return flow;
  };

  const visitList = (list: List, before: State | undefined): Flow => {
    let flow: Flow = { success: before };
    for (const { andOr, sep } of list.items) {
      const entry = possible(flow);
      if (!entry || work > workLimit) break;
      if (list === root) itemPipelines.clear();
      let chain = visitPipeline(andOr.parts[0]!.pipeline, entry);
      for (const { op, pipeline } of andOr.parts.slice(1)) {
        if (work > workLimit) break;
        if (op === "&&") chain = merge({ ...chain, success: undefined }, visitPipeline(pipeline, chain.success));
        else chain = merge({ ...chain, failure: undefined }, visitPipeline(pipeline, chain.failure));
      }
      const { success: _success, failure: _failure, ...transfers } = flow;
      flow = merge(transfers, sep === "&" ? { success: entry } : chain);
    }
    return flow;
  };

  visitList(root, INITIAL);
  if (work > workLimit) {
    // An unfinished loop may still reach an already visited pipeline with different options.
    for (const pipeline of itemPipelines) {
      beforePipeline.delete(pipeline);
      onFailure.delete(pipeline);
    }
  }
  return { before: beforePipeline, onFailure };
}
