import { type Operator, type Segment, splitCommand } from "./split.js";
import { skipOpaque, skipParen } from "./scanner.js";
import { firstWord } from "./words.js";

// A deliberately small tree over the split segments: just enough structure to know
// which pipeline, `&&`/`||` chain, list and group a command belongs to. Malformed
// input never throws; stray closers are skipped and missing ones end at the end.

export interface Leaf {
  kind: "cmd";
  text: string;
  order: number;
  /** Inside an `if`/`while` condition or a function body: not a run of its own. */
  skip: boolean;
  parent: Pipeline;
  /** Offsets in the command, exact when it has no heredocs and no continued lines. */
  start: number;
  end: number;
}
export interface Group {
  kind: "group";
  type: "(" | "$(" | "{" | "if" | "while" | "for" | "case" | "func";
  lists: List[];
  parent: Pipeline;
  start: number;
  end: number;
  redirected?: true;
  branches?: Branch[];
  condition?: List;
  until?: true;
  emptyFor?: true;
  definition?: { name: string; body: Command };
  /** The leaves inside: `first <= order < last`. Includes the condition of an `if` or `while`. */
  first: number;
  last: number;
}
export type Command = Leaf | Group;
interface Branch {
  condition?: List;
  body: List;
}
export interface Pipeline {
  commands: Command[];
  parent: AndOr;
}
export interface AndOr {
  parts: Array<{ op: "" | "&&" | "||"; pipeline: Pipeline }>;
  parent: List;
}
export interface List {
  items: Array<{ andOr: AndOr; sep: Operator }>;
  parent: Group | null;
}
export interface Tree {
  root: List;
  /** Every simple command in source order, plus `case` headers. */
  leaves: Leaf[];
}

type Token = (
  | { t: "open"; k: Group["type"]; text: string }
  | { t: "word"; k: "then" | "elif" | "else" | "do" }
  | { t: "close"; k: ")" | "}" | "fi" | "done" | "esac"; redirected?: true }
  | { t: "cmd"; text: string }
  | { t: "op"; op: Operator }
) & { start: number; end: number };

const FUNCTION = /^(?:function\s+([^\s(){}]+)\s*(?:\(\s*\))?|([A-Za-z_][\w:.-]*)\s*\(\s*\))\s*/;
const KEYWORD = /^(if|while|until|for|select|case|then|elif|else|do|fi|done|esac)(?=\s|$|[)<>])/;

function unmatchedParen(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] === "(") depth++;
    if (text[i] === ")" && depth-- === 0) return i;
    const next = skipOpaque(text, i);
    i = next > i ? next : i + 1;
  }
  return text.length;
}

function tokenize(segments: Segment[]): Token[] {
  const tokens: Token[] = [];
  for (const segment of segments) {
    let rest = segment.text;
    let closed = false;
    // `rest` is always the tail of the segment, so its length gives the position.
    const here = (): number => segment.start + segment.text.length - rest.length;
    while ((rest = rest.trim()) !== "") {
      rest = rest.replace(/^time\s+(?:-p\s+)?(?=[({])/, ""); // `time ( ... )` times a group
      const at = here();
      const to = (length: number): { start: number; end: number } => ({ start: at, end: at + length });
      const fn = FUNCTION.exec(rest);
      const kw = KEYWORD.exec(rest)?.[1];
      if (fn) {
        tokens.push({ t: "open", k: "func", text: (fn[1] ?? fn[2])!, ...to(fn[0].length) });
        rest = rest.slice(fn[0].length);
      } else if (
        (segment.next === "|" || segment.next === "|&") && rest.startsWith("$(") &&
        !rest.startsWith("$((") && rest.endsWith(")") && skipParen(rest, 2) === rest.length
      ) {
        // A standalone substitution feeding a filter. Substitutions used as words stay opaque.
        tokens.push({ t: "open", k: "$(", text: rest, ...to(2) });
        const inner = splitCommand(rest.slice(2, -1)).map((s) => ({ ...s, start: s.start + at + 2 }));
        for (const token of tokenize(inner)) tokens.push(token);
        tokens.push({ t: "close", k: ")", start: at + rest.length - 1, end: at + rest.length });
        rest = "";
      } else if (rest[0] === "(" && !/^\(\([^()]*\)\)/.test(rest)) {
        tokens.push({ t: "open", k: "(", text: rest, ...to(1) });
        rest = rest.slice(1);
      } else if (/^\{(?=\s|$)/.test(rest)) {
        tokens.push({ t: "open", k: "{", text: rest, ...to(1) });
        rest = rest.slice(1);
      } else if (rest[0] === ")" || /^\}(?=\s|$|\))/.test(rest)) {
        tokens.push({ t: "close", k: rest[0] as ")" | "}", ...to(1) });
        rest = rest.slice(1);
        closed = true;
      } else if (kw === "for" || kw === "select" || kw === "case") {
        tokens.push({ t: "open", k: kw === "case" ? "case" : "for", text: rest, ...to(rest.length) });
        rest = "";
      } else if (kw === "if" || kw === "while" || kw === "until") {
        tokens.push({ t: "open", k: kw === "if" ? "if" : "while", text: kw, ...to(kw.length) });
        rest = rest.slice(kw.length);
      } else if (kw === "fi" || kw === "done" || kw === "esac") {
        tokens.push({ t: "close", k: kw, ...to(kw.length) });
        rest = rest.slice(kw.length);
        closed = true;
      } else if (kw !== undefined) {
        tokens.push({ t: "word", k: kw as "then" | "elif" | "else" | "do", ...to(kw.length) });
        rest = rest.slice(kw.length);
      } else {
        const end = unmatchedParen(rest);
        const text = rest.slice(0, end).trim();
        // After a closer only redirections can follow: `) 2>&1`. They belong to the group.
        const closer = tokens.at(-1);
        if (closed && closer?.t === "close") {
          closer.end = at + text.length;
          closer.redirected = true;
        } else if (text !== "") tokens.push({ t: "cmd", text, ...to(text.length) });
        rest = rest.slice(end);
      }
    }
    if (segment.next !== "") tokens.push({ t: "op", op: segment.next, start: here(), end: here() });
  }
  return tokens;
}

export function parseTree(segments: Segment[]): Tree {
  const tokens = tokenize(segments);
  const leaves: Leaf[] = [];
  let pos = 0;
  let skipDepth = 0;

  const isWord = (tok: Token, ...ks: string[]): boolean => tok.t === "word" && ks.includes(tok.k);
  const isClose = (tok: Token, k: string): boolean => tok.t === "close" && tok.k === k;
  const isOp = (tok: Token | undefined, ...ops: Operator[]): tok is Token & { t: "op" } =>
    tok?.t === "op" && ops.includes(tok.op);

  const leaf = (token: Token & { text: string }, parent: Pipeline): Leaf => {
    const { text, start, end } = token;
    const node: Leaf = { kind: "cmd", text, order: leaves.length, skip: skipDepth > 0, parent, start, end };
    leaves.push(node);
    return node;
  };

  const parseList = (parent: Group | null, stop: (tok: Token) => boolean): List => {
    const list: List = { items: [], parent };
    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      if (stop(tok)) break;
      if (tok.t !== "cmd" && tok.t !== "open") {
        pos++;
        continue;
      }
      const andOr = parseAndOr(list);
      let sep: Operator = "";
      const after = tokens[pos];
      if (isOp(after, ";", "\n", "&")) {
        sep = after.op;
        pos++;
      }
      list.items.push({ andOr, sep });
    }
    return list;
  };

  const parseAndOr = (parent: List): AndOr => {
    const node: AndOr = { parts: [], parent };
    node.parts.push({ op: "", pipeline: parsePipeline(node) });
    for (let tok = tokens[pos]; isOp(tok, "&&", "||"); tok = tokens[pos]) {
      pos++;
      node.parts.push({ op: tok.op as "&&" | "||", pipeline: parsePipeline(node) });
    }
    return node;
  };

  const parsePipeline = (parent: AndOr): Pipeline => {
    const node: Pipeline = { commands: [], parent };
    node.commands.push(parseCommand(node));
    while (isOp(tokens[pos], "|", "|&")) {
      pos++;
      node.commands.push(parseCommand(node));
    }
    return node;
  };

  const skipping = <T>(fn: () => T): T => {
    skipDepth++;
    try {
      return fn();
    } finally {
      skipDepth--;
    }
  };

  const parseCommand = (parent: Pipeline): Command => {
    const tok = tokens[pos];
    if (tok?.t === "cmd") {
      pos++;
      return leaf(tok, parent);
    }
    if (tok?.t !== "open") {
      const at = tok?.start ?? tokens.at(-1)?.end ?? 0;
      return { kind: "cmd", text: "", order: leaves.length, skip: true, parent, start: at, end: at };
    }
    pos++;
    const group: Group = { kind: "group", type: tok.k, lists: [], parent, start: tok.start, end: tok.end, first: leaves.length, last: 0 };
    const body = (stop: (t: Token) => boolean): void => {
      group.lists.push(parseList(group, stop));
    };
    const closeGroup = (closer: string): void => {
      const close = tokens[pos];
      if (close?.t !== "close" || close.k !== closer) return;
      if (close.redirected) group.redirected = true;
      pos++;
    };
    switch (tok.k) {
      case "(":
      case "$(":
      case "{": {
        const closer = tok.k === "{" ? "}" : ")";
        body((t) => isClose(t, closer));
        closeGroup(closer);
        break;
      }
      case "if": {
        const branches: Branch[] = [];
        const endBranch = (t: Token): boolean => isWord(t, "elif", "else") || isClose(t, "fi");
        for (;;) {
          const condition = skipping(() => parseList(group, (t) => isWord(t, "then") || isClose(t, "fi")));
          const then = tokens[pos];
          if (!then || !isWord(then, "then")) break;
          pos++;
          const list = parseList(group, endBranch);
          branches.push({ condition, body: list });
          const next = tokens[pos];
          if (!next || !isWord(next, "elif")) break;
          pos++;
        }
        const otherwise = tokens[pos];
        if (otherwise && isWord(otherwise, "else")) {
          pos++;
          branches.push({ body: parseList(group, (t) => isClose(t, "fi")) });
        }
        group.branches = branches;
        closeGroup("fi");
        break;
      }
      case "while":
        group.condition = skipping(() => parseList(group, (t) => isWord(t, "do") || isClose(t, "done")));
        if (tok.text === "until") group.until = true;
        if (tokens[pos] && isWord(tokens[pos]!, "do")) {
          pos++;
          body((t) => isClose(t, "done"));
        }
        closeGroup("done");
        break;
      case "for":
        if (/^for\s+[A-Za-z_]\w*\s+in$/.test(tok.text)) group.emptyFor = true;
        while (pos < tokens.length && !isWord(tokens[pos]!, "do")) pos++;
        body((t) => isClose(t, "done"));
        closeGroup("done");
        break;
      case "case": {
        // Patterns such as `a|b)` do not survive the split, so the branches stay opaque.
        skipping(() => leaf(tok, parent));
        for (let depth = 1; pos < tokens.length && depth > 0; pos++) {
          const t = tokens[pos]!;
          if (t.t === "open" && t.k === "case") depth++;
          if (isClose(t, "esac")) depth--;
        }
        break;
      }
      case "func":
        while (isOp(tokens[pos], "\n")) pos++;
        group.definition = { name: tok.text, body: skipping(() => parseCommand(parent)) };
        break;
    }
    group.last = leaves.length;
    group.end = tokens[Math.min(pos, tokens.length) - 1]!.end;
    return group;
  };

  const root = parseList(null, () => false);
  return { root, leaves };
}

/** The word shown to people for a command: its name, or the keyword of a compound command. */
export function commandWord(command: Command): string {
  if (command.kind === "cmd") return firstWord(command.text);
  if (command.type === "(" || command.type === "$(" || command.type === "{") {
    const first = command.lists[0]?.items[0]?.andOr.parts[0]?.pipeline.commands[0];
    return first ? commandWord(first) : command.type;
  }
  return command.type;
}
