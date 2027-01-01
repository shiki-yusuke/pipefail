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

/**
 * The words of one simple command: quotes removed, redirections dropped,
 * unquoted parentheses returned as words of their own.
 */
export function shellWords(text: string): string[] {
  const words: string[] = [];
  let word = "";
  let started = false;
  let skipNext = false; // the next word is a redirection target
  const end = (): void => {
    if (started && !skipNext) words.push(word);
    if (started) skipNext = false;
    word = "";
    started = false;
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      end();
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
      end();
      words.push(c);
      i++;
      continue;
    }
    const redirect = /^(?:&>>?|<<<|<<[-~]?|<>|[<>]&|>>|>\||[<>])/.exec(text.slice(i, i + 3));
    if (redirect && text[i + 1] !== "(") {
      if (/^\d+$/.test(word)) {
        word = "";
        started = false;
      }
      end();
      skipNext = true;
      i += redirect[0].length;
      continue;
    }
    const next = skipOpaque(text, i);
    if (next > i) {
      word += unquote(text.slice(i, next));
      i = next;
    } else {
      word += c;
      i++;
    }
    started = true;
  }
  end();
  return words;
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
