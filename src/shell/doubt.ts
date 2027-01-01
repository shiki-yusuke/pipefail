import type { AndOr, Leaf, Tree } from "./tree.js";

const CANDIDATE = /(?:^|[^A-Za-z0-9_$./{-])(?:set|setopt|unsetopt|shopt|emulate)(?![A-Za-z0-9_./=-])/;
/** Clusters of the flags Bash's `set` knows. A name glued to `o`, as in zsh's `+opipefail`, holds other letters. */
const SET_FLAG = /^[-+][abefhkmnptuvxBCEHPTo]+$/;
const TAKES_NAME = /^[-+][A-Za-z]*o$/;
/** The names Bash's `set -o` knows. Bash stops at any other name, and zsh reads `no...` as turning an option off. */
const SET_NAMES = new Set([
  "allexport", "braceexpand", "emacs", "errexit", "errtrace", "functrace", "hashall", "histexpand", "history",
  "ignoreeof", "keyword", "monitor", "noclobber", "noexec", "noglob", "nolog", "notify", "nounset", "onecmd",
  "physical", "pipefail", "posix", "privileged", "verbose", "vi", "xtrace",
]);
const ZSH_ARG = /^[A-Za-z_]+$/;
/** Whitespace a shell does not split words on, such as a no-break space or a carriage return. */
const ODD_SPACE = /[^\S \t\n]/;

function isPlain(leaf: Leaf, background: Set<AndOr>): boolean {
  const pipeline = leaf.parent;
  const chain = pipeline.parent;
  if (chain.parent.parent !== null || pipeline.commands.length !== 1 || pipeline.commands[0] !== leaf) return false;
  if (background.has(chain)) return false;

  const first = chain.parts[0]?.pipeline === pipeline;
  const [head, ...args] = leaf.text.replace(/^[ \t]+|[ \t]+$/g, "").split(/[ \t]+/);
  if (head === "set") {
    // A flag ending in `o` takes the next argument as its name, so each needs one, and a name needs such a flag.
    const placed = (arg: string, i: number): boolean =>
      SET_FLAG.test(arg)
        ? !TAKES_NAME.test(arg) || SET_NAMES.has(args[i + 1] ?? "")
        : SET_NAMES.has(arg) && TAKES_NAME.test(args[i - 1] ?? "");
    return args.every(placed) && (first || args.every((arg) => !arg.startsWith("+")));
  }
  if (head !== "setopt" && head !== "unsetopt") return false;
  return (head === "setopt" || first) && args.length > 0 &&
    args.every((arg) => ZSH_ARG.test(arg) && !arg.replace(/_/g, "").toLowerCase().startsWith("no"));
}

/** One option candidate outside the plain forms makes the whole command doubtful. */
export function hasDoubtfulOptions({ root, leaves }: Tree, command: string): boolean {
  const background = new Set(root.items.filter(({ sep }) => sep === "&").map(({ andOr }) => andOr));
  const odd = ODD_SPACE.test(command);
  return leaves.some((leaf) => CANDIDATE.test(leaf.text) && (odd || !isPlain(leaf, background)));
}
