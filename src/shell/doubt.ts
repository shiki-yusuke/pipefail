import type { AndOr, Leaf, Tree } from "./tree.js";

const CANDIDATE = /(?:^|[^A-Za-z0-9_$./{-])(?:set|setopt|unsetopt|shopt|emulate)(?![A-Za-z0-9_./=-])/;
const SET_ARG = /^(?:[-+][A-Za-z]+|[a-z]+)$/;
const ZSH_ARG = /^[A-Za-z_]+$/;

function isPlain(leaf: Leaf, background: Set<AndOr>): boolean {
  const pipeline = leaf.parent;
  const chain = pipeline.parent;
  if (chain.parent.parent !== null || pipeline.commands.length !== 1 || pipeline.commands[0] !== leaf) return false;
  if (background.has(chain)) return false;

  const first = chain.parts[0]?.pipeline === pipeline;
  const [head, ...args] = leaf.text.split(/\s+/);
  if (head === "set") {
    return args.every((arg) => SET_ARG.test(arg)) && (first || args.every((arg) => !arg.startsWith("+")));
  }
  if (head !== "setopt" && head !== "unsetopt") return false;
  return (head === "setopt" || first) && args.length > 0 &&
    args.every((arg) => ZSH_ARG.test(arg) && !arg.replace(/_/g, "").toLowerCase().startsWith("no"));
}

/** One option candidate outside the plain forms makes the whole command doubtful. */
export function hasDoubtfulOptions({ root, leaves }: Tree): boolean {
  const background = new Set(root.items.filter(({ sep }) => sep === "&").map(({ andOr }) => andOr));
  return leaves.some((leaf) => CANDIDATE.test(leaf.text) && !isPlain(leaf, background));
}
