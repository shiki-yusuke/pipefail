import { atWordStart, skipComment, skipOpaque, skipParen } from "./scanner.js";

interface Pending {
  delimiter: string;
  /** What may precede the terminator: nothing, tabs (`<<-`) or any blanks (`<<~`). */
  indent: "" | "-" | "~";
}

const OPERATOR = /^<<([-~]?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w!.-]+))/;

/** `((1 << 3))` is arithmetic, not a heredoc. Undefined when the parentheses are subshells. */
function arithmeticEnd(s: string, i: number): number | undefined {
  if (s[i + 1] !== "(") return undefined;
  const inner = skipParen(s, i + 2);
  return s[inner] === ")" ? inner + 1 : undefined;
}

/**
 * Remove heredoc bodies, up to and including the terminator line. The `<<EOF`
 * operator itself stays. Heredocs inside `$(...)` are handled too, also within
 * double quotes: `git commit -m "$(cat <<'EOF' ...)"`.
 * An unterminated heredoc swallows the rest of the text, as it does in a shell.
 */
export function stripHeredocs(command: string): string {
  if (!command.includes("<<")) return command;
  const s = command;
  const cuts: Array<[number, number]> = [];
  let pending: Pending[] = [];

  const skipBodies = (start: number): number => {
    let i = start;
    for (const doc of pending) {
      let closed = false;
      while (i < s.length && !closed) {
        const nl = s.indexOf("\n", i);
        const end = nl === -1 ? s.length : nl;
        let line = s.slice(i, end).replace(/\r$/, "");
        if (doc.indent === "-") line = line.replace(/^\t+/, "");
        if (doc.indent === "~") line = line.trimStart();
        closed = line === doc.delimiter;
        i = nl === -1 ? s.length : nl + 1;
      }
    }
    pending = [];
    if (i > start) cuts.push([start, i]);
    return i;
  };

  const walkDouble = (start: number): number => {
    let i = start;
    while (i < s.length) {
      if (s[i] === '"') return i + 1;
      if (s.startsWith("$((", i)) i = skipParen(s, i + 2);
      else if (s.startsWith("$(", i)) i = walkCode(i + 2, ")");
      else if (s[i] === "\\" || s[i] === "`" || s.startsWith("${", i)) i = skipOpaque(s, i);
      else i++;
    }
    return i;
  };

  const walkCode = (start: number, close: string): number => {
    let i = start;
    while (i < s.length) {
      const c = s[i]!;
      if (close !== "" && c === close) return i + 1;
      if (c === "\n") {
        i++;
        if (pending.length > 0) i = skipBodies(i);
      } else if (c === "#" && atWordStart(s, i)) i = skipComment(s, i);
      else if (c === '"') i = walkDouble(i + 1);
      else if (s.startsWith("$((", i)) i = skipParen(s, i + 2);
      else if (s.startsWith("$(", i)) i = walkCode(i + 2, ")");
      else if (c === "(") i = arithmeticEnd(s, i) ?? walkCode(i + 1, ")");
      else if (s.startsWith("<<<", i)) i += 3;
      else if (s.startsWith("<<", i)) {
        const m = OPERATOR.exec(s.slice(i, i + 200));
        if (m) {
          pending.push({ indent: m[1] as Pending["indent"], delimiter: (m[2] ?? m[3] ?? m[4])! });
          i += m[0].length;
        } else i += 2;
      } else {
        const next = skipOpaque(s, i);
        i = next > i ? next : i + 1;
      }
    }
    return i;
  };

  walkCode(0, "");
  let out = "";
  let from = 0;
  for (const [a, b] of cuts) {
    out += s.slice(from, a);
    from = b;
  }
  return out + s.slice(from);
}
