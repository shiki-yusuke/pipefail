import { skipOpaque, skipParen } from "./scanner.js";

const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

export function isAssignment(word: string): boolean {
  return ASSIGNMENT.test(word);
}

function unquote(raw: string): string {
  if (raw.startsWith("$'")) return raw.slice(2, -1);
  if (raw.startsWith("'") || raw.startsWith('"')) return raw.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  if (raw.startsWith("\\")) return raw.slice(1);
  return raw;
}

interface Redirect {
  op: string;
  fd: string;
  target?: string;
}

/** Read the words and redirections of a simple command without performing expansions. */
export function readShellCommand(text: string): { words: string[]; rawWords: string[]; redirects: Redirect[] } {
  const words: string[] = [];
  const rawWords: string[] = [];
  const redirects: Redirect[] = [];
  let word = "";
  let start = -1;
  let redirectTo: Redirect | undefined;
  const end = (at: number): void => {
    if (start === -1) return;
    if (redirectTo) redirectTo.target = word;
    else {
      words.push(word);
      rawWords.push(text.slice(start, at));
    }
    word = "";
    start = -1;
    redirectTo = undefined;
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      end(i);
      i++;
      continue;
    }
    if (c === "(" && isAssignment(word)) {
      const close = skipParen(text, i + 1); // array literal
      word += text.slice(i, close);
      i = close;
      continue;
    }
    if (c === "(" || c === ")") {
      end(i);
      words.push(c);
      rawWords.push(c);
      i++;
      continue;
    }
    const redirect = /^(?:&>>?|<<<|<<[-~]?|<>|[<>]&|>>|>\||[<>])/.exec(text.slice(i, i + 3));
    if (redirect && text[i + 1] !== "(") {
      let fd = "";
      if (start !== -1 && !redirectTo && !redirect[0].startsWith("&") && /^\d+$/.test(text.slice(start, i))) {
        fd = word;
        word = "";
        start = -1;
      }
      end(i);
      redirectTo = { op: redirect[0], fd };
      redirects.push(redirectTo);
      i += redirect[0].length;
      continue;
    }
    if (start === -1) start = i;
    const next = skipOpaque(text, i);
    if (next > i) {
      word += unquote(text.slice(i, next));
      i = next;
    } else {
      word += c;
      i++;
    }
  }
  end(text.length);
  return { words, rawWords, redirects };
}

/** Command words with quotes removed and unquoted parentheses as words of their own. */
export function shellWords(text: string): string[] {
  return readShellCommand(text).words;
}

export function baseName(word: string): string {
  return word.replace(/\/+$/, "").split("/").pop() || word;
}

/** The command name a segment runs, for display: `FOO=1 /usr/bin/tail -5` -> `tail`. */
export function firstWord(text: string): string {
  const words = shellWords(text);
  const head = words.find((w) => !isAssignment(w) && w !== "(" && w !== "{");
  if (head !== undefined) return baseName(head);
  return words.some(isAssignment) ? "assignment" : text.trim().split(/\s/)[0]!;
}
