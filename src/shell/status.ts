import { expandableText, skipParen } from "./scanner.js";
import { isAssignment, shellWords } from "./words.js";

// References to an exit status in the text of one command: `$?`, `${PIPESTATUS[0]}`
// (bash, counted from 0) and `$pipestatus[1]` (zsh, counted from 1).

const DOLLAR = /\$\?|\$\{\?\}/;
const PIPE_STATUS = /\$\{?(PIPESTATUS|pipestatus)(?:\[([^\]]*)\])?\}?/g;
/** Inside `(( ))` the dollar sign is optional. */
const PIPE_STATUS_BARE = /\$?\{?(PIPESTATUS|pipestatus)(?:\[([^\]]*)\])?\}?/g;

export interface StatusSource {
  /** Position of the check in its pipeline, counted from 0. */
  stage: number;
  /** Whether `$?` holds the status too; after `check | tail` it does not. */
  dollar: boolean;
}

/** `$?` inside `$(...)` can belong to a command in there, so substitutions are dropped. */
function withoutSubstitutions(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; ) {
    if (s.startsWith("$(", i) && s[i + 2] !== "(") i = skipParen(s, i + 2);
    else out += s[i++];
  }
  return out;
}

function pipeStatusRefs(text: string, stage: number): RegExpMatchArray[] {
  return [...text.matchAll(text.startsWith("((") ? PIPE_STATUS_BARE : PIPE_STATUS)].filter(([, name, index]) => {
    if (index === "@" || index === "*") return true;
    const bash = name === "PIPESTATUS";
    if (index === undefined) return bash ? stage === 0 : true; // bash: the first element, zsh: all of them
    return /^\d+$/.test(index) && Number(index) === (bash ? stage : stage + 1);
  });
}

/** Which kind of reference to the status of `source` a command contains, if any. */
export function readsStatus(text: string, source: StatusSource): "dollar" | "pipestatus" | undefined {
  const live = withoutSubstitutions(expandableText(text));
  if (source.dollar && DOLLAR.test(live)) return "dollar";
  return pipeStatusRefs(live, source.stage).length > 0 ? "pipestatus" : undefined;
}

/** The text `echo` or `printf` would write, with its expansions still in place. */
function echoedText(text: string): string {
  const words = shellWords(text);
  const [head = "", ...args] = words.slice(words.findIndex((w) => !isAssignment(w)));
  let echoed: string;
  if (head === "printf") {
    const rest = args.slice(1);
    echoed = (args[0] ?? "").replace(/%(?:%|[-+ #0-9.]*[a-zA-Z])/g, (m) => (m === "%%" ? "%" : (rest.shift() ?? "")));
  } else echoed = args.filter((a) => !/^-[neE]+$/.test(a)).join(" ");
  return echoed.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

const EXPANSION = /\$(?:\{[^}]*\}|\([^)]*\)|\w+(?:\[[^\]]*\])?|[?!#$@*])/;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What the output has to contain when a command printed a PIPESTATUS: the fixed text
 * in front of the reference followed by a number, or else a line that is only numbers.
 * In zsh `${PIPESTATUS[0]}` is empty, so the command alone does not prove anything.
 */
export function echoPatterns(text: string, reference: number | string): RegExp[] {
  const echoed = echoedText(text);
  const refs =
    typeof reference === "number"
      ? pipeStatusRefs(echoed, reference)
      : [...echoed.matchAll(new RegExp(`\\$\\{?${reference}(?!\\w)(?:\\[[^\\]]*\\])?\\}?`, "g"))];
  return refs.map((ref) => {
    const before = echoed.slice(0, ref.index).split("\n").at(-1)!.split(EXPANSION).at(-1)!.trim();
    if (before !== "") return new RegExp(`${escape(before)}[ \\t]*\\d`);
    const after = echoed.slice(ref.index! + ref[0].length).split("\n")[0]!.split(EXPANSION)[0]!.trim();
    return new RegExp(`^[ \\t]*\\d+(?:[ \\t]+\\d+)*[ \\t]*${after === "" ? "$" : escape(after)}`, "m");
  });
}

/** Whether a command sends its standard output to /dev/null. */
export function isDiscarded(text: string): boolean {
  return /(?:^|[^0-9])[1&]?>>?\s*\/dev\/null/.test(text);
}
