import { stripHeredocs } from "./heredoc.js";
import { atWordStart, skipComment, skipOpaque } from "./scanner.js";

export type Operator = "" | "|" | "|&" | "||" | "&&" | ";" | "\n" | "&";

export interface Segment {
  text: string;
  /** The operator that follows this segment. */
  next: Operator;
  /** Where the text starts, counted in the command after `stripHeredocs`. */
  start: number;
}

/** `[[ a || b ]]` and `((i < 3))` are single commands even though they contain operators. */
function skipTest(s: string, i: number): number {
  if (/^\[\[\s/.test(s.slice(i, i + 3))) {
    for (let j = i + 2; j < s.length; ) {
      if (s.startsWith("]]", j)) return j + 2;
      const next = skipOpaque(s, j);
      j = next > j ? next : j + 1;
    }
    return i;
  }
  const m = s.startsWith("((", i) ? /^\(\([^()]*\)\)/.exec(s.slice(i)) : null;
  return m ? i + m[0].length : i;
}

function operatorAt(s: string, i: number): Operator {
  const c = s[i];
  const d = s[i + 1];
  const prev = i > 0 ? s[i - 1] : "";
  if (c === "\n" || c === ";") return c;
  if (c === "|") {
    if (prev === ">") return ""; // `>|` redirects
    return d === "|" ? "||" : d === "&" ? "|&" : "|";
  }
  if (c === "&") {
    if (d === "&") return "&&";
    if (d === ">" || prev === ">" || prev === "<") return ""; // `&>`, `>&`, `2>&1`
    return "&";
  }
  return "";
}

/** Join lines that end in a backslash. Quoted text and comments stay as they are. */
export function joinLines(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; ) {
    if (s.startsWith("\\\n", i)) {
      i += 2;
      continue;
    }
    const comment = s[i] === "#" && atWordStart(s, i);
    const end = Math.max(comment ? skipComment(s, i) : skipOpaque(s, i), i + 1);
    out += s.slice(i, end);
    i = end;
  }
  return out;
}

/** The comments of a command line: `#` inside quotes and heredocs does not start one. */
export function commentsOf(command: string): string[] {
  const comments: string[] = [];
  split(command, comments);
  return comments;
}

/** Split a command line on its unquoted operators. Empty segments are dropped. */
export function splitCommand(command: string): Segment[] {
  return split(command, []);
}

function split(command: string, comments: string[]): Segment[] {
  const s = stripHeredocs(command);
  const segments: Segment[] = [];
  let text = "";
  let start = 0;
  const push = (next: Operator): void => {
    const trimmed = text.trim();
    text = "";
    // A newline after an operator (`npm test |\n tail`) leaves nothing behind: keep the operator.
    if (trimmed !== "") segments.push({ text: trimmed, next, start });
  };

  for (let i = 0; i < s.length; ) {
    if (s.startsWith("\\\n", i)) {
      i += 2;
      continue;
    }
    if (atWordStart(s, i)) {
      if (s[i] === "#") {
        const end = skipComment(s, i);
        comments.push(s.slice(i, end));
        i = end;
        continue;
      }
      if (text.trim() === "") start = i;
      const end = skipTest(s, i);
      if (end > i) {
        text += s.slice(i, end);
        i = end;
        continue;
      }
    }
    if (text.trim() === "") start = i;
    const end = skipOpaque(s, i);
    if (end > i) {
      text += s.slice(i, end);
      i = end;
      continue;
    }
    const op = operatorAt(s, i);
    if (op !== "") {
      push(op);
      i += op.length;
      continue;
    }
    text += s[i];
    i++;
  }
  push("");
  const last = segments.at(-1);
  if (last?.next === "\n") last.next = "";
  return segments;
}
