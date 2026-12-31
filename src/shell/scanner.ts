// Low-level helpers that know which stretches of shell text are opaque:
// quotes, escapes, $(...), ${...}, backticks and process substitutions.

/** True when position `i` starts a new shell word, which is where `#` begins a comment. */
export function atWordStart(s: string, i: number): boolean {
  return i === 0 || /[\s;|&()]/.test(s[i - 1]!);
}

/** Index of the newline that ends the comment starting at `i` (or the end of the text). */
export function skipComment(s: string, i: number): number {
  const nl = s.indexOf("\n", i);
  return nl === -1 ? s.length : nl;
}

function skipUntil(s: string, i: number, close: string, escapes: boolean): number {
  while (i < s.length) {
    if (escapes && s[i] === "\\") i += 2;
    else if (s[i] === close) return i + 1;
    else i++;
  }
  return s.length;
}

function skipDouble(s: string, i: number): number {
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") i += 2;
    else if (c === '"') return i + 1;
    else if (c === "`") i = skipUntil(s, i + 1, "`", true);
    else if (c === "$" && s[i + 1] === "(") i = skipParen(s, i + 2);
    else if (c === "$" && s[i + 1] === "{") i = skipBrace(s, i + 2);
    else i++;
  }
  return s.length;
}

function skipBrace(s: string, i: number): number {
  while (i < s.length) {
    if (s[i] === "}") return i + 1;
    const next = skipOpaque(s, i);
    i = next > i ? next : i + 1;
  }
  return s.length;
}

/** `i` is just after an opening parenthesis; returns the index after its closing one. */
export function skipParen(s: string, i: number): number {
  let depth = 1;
  while (i < s.length) {
    const c = s[i];
    if (c === "#" && atWordStart(s, i)) {
      i = skipComment(s, i);
      continue;
    }
    if (c === "(") depth++;
    if (c === ")" && --depth === 0) return i + 1;
    const next = skipOpaque(s, i);
    i = next > i ? next : i + 1;
  }
  return s.length;
}

/** When an opaque construct starts at `i`, returns the index just after it; otherwise `i`. */
export function skipOpaque(s: string, i: number): number {
  const c = s[i];
  const d = s[i + 1];
  if (c === "\\") return Math.min(i + 2, s.length);
  if (c === "'") return skipUntil(s, i + 1, "'", false);
  if (c === '"') return skipDouble(s, i + 1);
  if (c === "`") return skipUntil(s, i + 1, "`", true);
  if (c === "$" && d === "'") return skipUntil(s, i + 2, "'", true);
  if (c === "$" && d === "(") return skipParen(s, i + 2);
  if (c === "$" && d === "{") return skipBrace(s, i + 2);
  if ((c === "<" || c === ">") && d === "(") return skipParen(s, i + 2);
  return i;
}

/** The text with single-quoted strings and escaped characters removed: what can still expand. */
export function expandableText(s: string): string {
  let out = "";
  let inDouble = false;
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (c === "\\") i += 2;
    else if (c === "'" && !inDouble) i = skipOpaque(s, i);
    else {
      if (c === '"') inDouble = !inDouble;
      out += c;
      i++;
    }
  }
  return out;
}
