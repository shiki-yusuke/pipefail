import type { Command, Group, Leaf, List, Pipeline, Tree } from "./tree.js";
import { isAssignment, readShellCommand } from "./words.js";

/** A flag is true only when it is known to be on. Off and unknown both lose the guarantee. */
interface ShellOptions {
  pipefail: boolean;
  errexit: boolean;
}

export const DEFAULT_OPTIONS: ShellOptions = { pipefail: false, errexit: false };

type Definition = NonNullable<Group["definition"]>;
interface State extends ShellOptions {
  /** A null binding means the function may be defined differently on different paths. */
  functions: ReadonlyMap<string, Definition | null>;
  opaqueFunctions?: true;
}

interface Flow {
  success?: State;
  failure?: State;
  returned?: State;
  loopControl?: State;
}

const INITIAL: State = { ...DEFAULT_OPTIONS, functions: new Map() };
const OPAQUE: State = { ...INITIAL, opaqueFunctions: true };

function binding(state: State, name: string): Definition | null | undefined {
  return state.functions.get(name) ?? (state.functions.has(name) || state.opaqueFunctions ? null : undefined);
}

function commonOptions(a: ShellOptions, b: ShellOptions): ShellOptions {
  return { pipefail: a.pipefail && b.pipefail, errexit: a.errexit && b.errexit };
}

/** Join paths that can reach the same command. Undefined means there is no such path. */
function join(a: State | undefined, b: State | undefined): State | undefined {
  if (!a || !b || a === b) return a ?? b;
  const options = commonOptions(a, b);
  const opaqueFunctions = a.opaqueFunctions || b.opaqueFunctions;
  let functions = a.functions;
  if (functions !== b.functions) {
    const shared = new Map<string, Definition | null>();
    for (const name of new Set([...functions.keys(), ...b.functions.keys()])) {
      const left = binding(a, name);
      const right = binding(b, name);
      const common = left === right ? left : null;
      if (common !== undefined && (common !== null || !opaqueFunctions)) shared.set(name, common);
    }
    if (shared.size !== functions.size || [...shared].some(([name, body]) => functions.get(name) !== body)) {
      functions = shared;
    }
  }
  if (options.pipefail === a.pipefail && options.errexit === a.errexit &&
      functions === a.functions && opaqueFunctions === a.opaqueFunctions) return a;
  return { ...options, functions, opaqueFunctions };
}

function merge(a: Flow, b: Flow): Flow {
  return {
    success: join(a.success, b.success),
    failure: join(a.failure, b.failure),
    returned: join(a.returned, b.returned),
    loopControl: join(a.loopControl, b.loopControl),
  };
}

const either = (state: State): Flow => ({ success: state, failure: state });
const possible = (flow: Flow): State | undefined => join(flow.success, flow.failure);
const unknownOptions = (state: State): State => ({ ...state, ...DEFAULT_OPTIONS });

const BASH_FLAGS = /^([-+])([aefhkmnoptuvxBCEHPT]+)$/;
const BASH_OPTION_NAMES = new Set([
  "allexport", "braceexpand", "emacs", "errexit", "errtrace", "functrace", "hashall", "histexpand",
  "history", "ignoreeof", "interactive-comments", "keyword", "monitor", "noclobber", "noexec",
  "noglob", "nolog", "notify", "nounset", "onecmd", "physical", "pipefail", "posix", "privileged",
  "verbose", "vi", "xtrace",
]);
const MAY_EXPAND = /[$`*?\[\]{}~]/;

/** Return the options after a readable setter; an unfamiliar argument may change either option. */
function setOptions(head: string, args: string[], before: State): State | undefined {
  const after = { ...before };
  if (head !== "set") {
    for (const arg of args) {
      const name = arg.toLowerCase().replace(/_/g, "");
      if (name !== "pipefail" && name !== "errexit") return undefined;
      after[name] = head === "setopt";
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
    const on = flags[1] === "-";
    for (const flag of flags[2]!) {
      if (flag === "e") after.errexit = on;
      if (flag !== "o") continue;
      const name = args[++i];
      if (name === undefined && (arg === "-o" || arg === "+o")) return after;
      if (name === undefined || !BASH_OPTION_NAMES.has(name)) return undefined;
      if (name === "pipefail" || name === "errexit") after[name] = on;
    }
  }
  return after;
}

function withRedirection(flow: Flow, before: State, redirected: boolean): Flow {
  return redirected ? { ...flow, failure: join(before, flow.failure) } : flow;
}

/** Options in the shell that evaluates each pipeline, before any of its stages run. */
export function pipelineOptions({ root }: Tree): Map<Pipeline, ShellOptions> {
  const at = new Map<Pipeline, ShellOptions>();
  const active = new Set<Definition>();
  let calls = 0;

  const invoke = (definition: Definition, before: State): Flow => {
    // Acyclic definitions can also expand to many calls, so bound this work per command.
    if (active.has(definition) || ++calls > 256) return either(OPAQUE);
    active.add(definition);
    try {
      const { returned, ...flow } = visitCommand(definition.body, before);
      return returned ? merge(flow, either(returned)) : flow;
    } finally {
      active.delete(definition);
    }
  };

  const visitLeaf = ({ text }: Leaf, before: State): Flow => {
    const { words, redirects } = readShellCommand(text);
    const negated = /^!\s/.test(text);
    if (negated) words.shift();
    if (/^time\s/.test(text)) {
      words.shift();
      if (words[0] === "-p") words.shift();
    }
    while (words.length > 0 && isAssignment(words[0]!)) words.shift();
    const [head = "", ...args] = words;

    const builtin = (name: string, parameters: string[]): Flow => {
      if (name === "set" || name === "setopt" || name === "unsetopt") {
        const after = setOptions(name, parameters, before);
        return after ? { success: after } : either(unknownOptions(before));
      }
      if (name === "source" || name === "." || name === "eval" || name === "trap" ||
          name === "!" || name === "time" || name === "enable" || MAY_EXPAND.test(name)) return either(OPAQUE);
      if (name === "shopt") return either(unknownOptions(before));
      if (name === "unset" && before.functions.size > 0) {
        const functions = new Map(before.functions);
        const dynamic = parameters.some((arg) => MAY_EXPAND.test(arg));
        for (const key of functions.keys()) {
          if (dynamic || parameters.includes(key)) functions.set(key, null);
        }
        return either({ ...before, functions });
      }
      if (name === "true" || name === ":") return { success: before };
      if (name === "false") return { failure: before };
      if (name === "exit") return {};
      if (name === "return" && active.size > 0) return { returned: before };
      if (name === "break" || name === "continue") return { loopControl: before };
      return either(before);
    };

    const definition = binding(before, head);
    let flow: Flow;
    if (definition === null) flow = either(OPAQUE);
    else if (definition) flow = invoke(definition, before);
    else if (head === "builtin" || head === "command") {
      if (head === "command" && args[0] === "-p") args.shift();
      if (args[0] === "--") args.shift();
      flow = builtin(args[0] ?? "", args.slice(1));
    } else flow = builtin(head, args);

    flow = withRedirection(flow, before, redirects.length > 0);
    return negated ? { ...flow, success: flow.failure, failure: flow.success } : flow;
  };

  const visitIf = (group: Group, before: State): Flow => {
    let remaining: State | undefined = before;
    let flow: Flow = {};
    for (const branch of group.branches ?? []) {
      if (!branch.condition) return merge(flow, visitList(branch.body, remaining));
      const condition = visitList(branch.condition, remaining);
      flow = merge(flow, { returned: condition.returned, loopControl: condition.loopControl });
      flow = merge(flow, visitList(branch.body, condition.success));
      remaining = condition.failure;
    }
    // An if with no matching branch succeeds without running a body.
    return merge(flow, { success: remaining });
  };

  const visitLoop = (group: Group, before: State): Flow => {
    const body = group.lists[0];
    if (!body) return either(OPAQUE);
    let entry = before;
    for (;;) {
      const condition = group.condition ? visitList(group.condition, entry) : either(entry);
      const iteration = visitList(body, group.until ? condition.failure : condition.success);
      // A break or continue may change the options before leaving or repeating the loop.
      const control = join(condition.loopControl, iteration.loopControl);
      const repeat = join(entry, join(possible(iteration), control))!;
      if (repeat === entry) {
        const finished = join(group.until ? condition.success : condition.failure, control);
        return { ...either(join(entry, finished)!), returned: join(condition.returned, iteration.returned) };
      }
      entry = repeat;
    }
  };

  const visitCommand = (command: Command, before: State): Flow => {
    if (command.kind === "cmd") return visitLeaf(command, before);
    if (command.type === "func") {
      const definition = command.definition!;
      const functions = new Map(before.functions).set(definition.name, definition);
      return { success: { ...before, functions } };
    }
    if (command.type === "case") return either(OPAQUE);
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
    const previous = at.get(pipeline);
    at.set(pipeline, previous ? commonOptions(previous, before) : before);
    if (pipeline.commands.length === 1) return visitCommand(pipeline.commands[0]!, before);
    let last: Flow = {};
    for (const command of pipeline.commands) last = visitCommand(command, before);
    // A shell can run the last stage in the current shell. That stage can remove a guarantee,
    // but the whole pipeline's success cannot prove that it enabled an option here.
    return {
      ...either(join(before, possible(last))!),
      returned: last.returned,
      loopControl: last.loopControl,
    };
  };

  const visitList = (list: List, before: State | undefined): Flow => {
    let flow: Flow = { success: before };
    for (const { andOr, sep } of list.items) {
      const entry = possible(flow);
      if (!entry) break;
      let chain = visitPipeline(andOr.parts[0]!.pipeline, entry);
      for (const { op, pipeline } of andOr.parts.slice(1)) {
        if (op === "&&") chain = merge({ ...chain, success: undefined }, visitPipeline(pipeline, chain.success));
        else chain = merge({ ...chain, failure: undefined }, visitPipeline(pipeline, chain.failure));
      }
      flow = merge({ returned: flow.returned, loopControl: flow.loopControl }, sep === "&" ? { success: entry } : chain);
    }
    return flow;
  };

  visitList(root, INITIAL);
  return at;
}
