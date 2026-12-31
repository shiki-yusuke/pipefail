import { KINDS, type ScanResult } from "../scan.js";
import { VERSION } from "../version.js";
import { count, number, oneLine, percent, windowLabel } from "./format.js";

export interface TerminalOptions {
  color: boolean;
  /** How many silent failures to list; undefined lists none. */
  details?: number;
}

const BAR = 24;
const LARGEST_MASKS = 4;

function bar(part: number, total: number): string {
  const cells = part === 0 ? 0 : Math.max(1, Math.round((part / total) * BAR));
  return "█".repeat(cells) + "░".repeat(BAR - cells);
}

/** `| tail 269 · | grep 122 · ; then more commands 65 · other 11`. A pipe into an unnamed command is part of `other`. */
export function maskLine(byMask: Record<string, number>): string {
  const groups = new Map<string, number>();
  let rest = 0;
  for (const [key, n] of Object.entries(byMask)) {
    if (key === "pipe:other") {
      rest += n;
      continue;
    }
    const colon = key.indexOf(":");
    const type = key.slice(0, colon);
    const label =
      type === "pipe" ? `| ${key.slice(colon + 1)}`
      : type === "sequence" ? "; then more commands"
      : type === "or" ? "|| fallback"
      : "&";
    groups.set(label, (groups.get(label) ?? 0) + n);
  }
  const sorted = [...groups].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  rest += sorted.slice(LARGEST_MASKS).reduce((sum, [, n]) => sum + n, 0);
  const shown = sorted.slice(0, LARGEST_MASKS).map(([label, n]) => `${label} ${number(n)}`);
  if (rest > 0) shown.push(`other ${number(rest)}`);
  return shown.join(" · ");
}

export function renderTerminal(result: ScanResult, options: TerminalOptions): string {
  const paint = (code: string) => (text: string) => (options.color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const bold = paint("1");
  const dim = paint("2");
  const red = paint("31");
  const yellow = paint("33");
  const green = paint("32");

  const { check_runs: checks } = result;
  const { lost } = checks;
  const lines = [
    `${bold(`pipefail ${VERSION}`)} — did your agent actually see the exit code?`,
    "",
    `  ${count(result.sessions, "session")} · ${windowLabel(result.window)} · ` +
      `${count(result.shell_commands, "shell command")} · ${count(checks.total, "check run")}`,
  ];
  if (result.skipped_files > 0) lines.push(`  ${count(result.skipped_files, "transcript")} could not be read`);
  if (result.skipped_commands > 0) {
    lines.push(`  ${count(result.skipped_commands, "shell command")} too long to analyse`);
  }
  if (checks.total === 0) {
    lines.push("", "  No test, lint, typecheck or build runs found in this window.");
    return `${lines.join("\n")}\n`;
  }

  const row = (label: string, n: number, color: (s: string) => string, note = ""): string =>
    `  ${label.padEnd(17)}${number(n).padStart(6)}${percent(n, checks.total).padStart(6)}  ${color(bar(n, checks.total))}${note}`;
  lines.push(
    `  (${KINDS.map((k) => `${k} ${number(checks.by_kind[k])}`).join(" · ")})`,
    "",
    row("exit code seen", checks.seen.total, green),
    row("exit code printed", checks.printed.total, yellow, dim("   (echo $? — visible only as text)")),
    ...(checks.opted_out.total > 0 ? [row("opted out", checks.opted_out.total, dim, dim("   (# pipefail: ok)"))] : []),
    row("exit code lost", lost.total, red),
  );

  if (lost.total > 0) {
    const outcome = (label: string, n: number): string => `      ${label.padEnd(34)}${number(n).padStart(7)}`;
    lines.push(
      `      ${dim(maskLine(lost.by_mask))}`,
      "",
      "  What the output said when the exit code was lost",
      outcome("passed", lost.output_pass),
      outcome("no recognised result in the output", lost.output_unknown),
      bold(red(outcome("failed, but the command exited 0", lost.silent_failures))),
    );
    if (lost.fail_then_claimed_pass > 0) {
      lines.push(`        … and after ${number(lost.fail_then_claimed_pass)} of these the agent said the checks passed`);
    }
    const reported = lost.output_fail - lost.silent_failures;
    if (reported > 0) lines.push(outcome("failed, reported as failure", reported));
  }

  if (options.details !== undefined) {
    const shown = result.silentFailures.slice(0, options.details);
    lines.push("", `  Most recent silent failures (${shown.length} of ${number(result.silentFailures.length)})`);
    for (const f of shown) {
      const summary = oneLine(f.summary ?? "", 120);
      lines.push(
        `      ${f.date?.slice(0, 10) ?? "unknown date"}  ${oneLine(f.project, 60)}  ${oneLine(f.command, 120)}`,
        `                  ${summary}${f.claimed_pass ? red(" · claimed pass") : ""}`,
      );
    }
  }

  lines.push(
    "",
    "  Stop it:   npx pipefail hook install",
    "  Share it:  npx pipefail --card pipefail.svg",
    "  Everything ran locally. Nothing left this machine.",
  );
  return `${lines.join("\n")}\n`;
}
