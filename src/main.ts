import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { advice, hiddenBy, segmentLabel } from "./hook/explain.js";
import { type Mode, type Scope, installHook, printHook, uninstallHook } from "./hook/install.js";
import { postToolUse } from "./hook/post-tool-use.js";
import { preToolUse } from "./hook/pre-tool-use.js";
import { isCard, renderCard } from "./render/card.js";
import { renderJson } from "./render/json.js";
import { renderTerminal } from "./render/terminal.js";
import { emptyResult, scan } from "./scan.js";
import { analyzeCommand, isLost } from "./shell/analyze.js";
import { suggestFix } from "./shell/fix.js";
import { defaultRoot } from "./transcript/discover.js";
import { VERSION } from "./version.js";

export interface Io {
  out(text: string): void;
  err(text: string): void;
  stdin(): Promise<string>;
  isTty: boolean;
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  /** Directory of the compiled files; the demo fixtures sit next to it. */
  distDir: string;
}

const HELP = `pipefail ${VERSION} — did your agent actually see the exit code?

Usage:
  pipefail [scan] [options]         scan local Claude Code transcripts
      --days N                      only transcripts changed in the last N days (default 30)
      --all                         every transcript
      --dir <path>                  transcript directory (default ~/.claude/projects)
      --project <substr>            only projects whose directory name contains <substr>
      --details [N]                 list the N most recent silent failures (default 10);
                                    the only option that prints command text
      --json                        print one JSON object
      --card <file.svg>             write a shareable image (aggregates only)
      --force                       let --card replace a file that is not a pipefail card
      --no-color                    plain output
  pipefail check "<command>"        exit 1 when the command hides the exit code of a check
  pipefail demo                     scan bundled synthetic transcripts
  pipefail hook install [--global | --project | --local] [--mode guard|warn] [--print]
  pipefail hook uninstall [--global | --project | --local]
  pipefail hook pre-tool-use | post-tool-use
                                    run as a Claude Code hook (JSON on stdin)
  pipefail --help | --version
`;

class UsageError extends Error {}

/** Whether `--card` may write here: a new file, or an earlier card. */
function isReplaceable(path: string): boolean {
  if (!existsSync(path)) return true;
  try {
    return isCard(readFileSync(path, "utf8"));
  } catch {
    return false; // a directory, or not readable
  }
}

/** The value of a flag: `--days 7` or `--days=7`. */
class Args {
  private readonly queue: string[];
  constructor(argv: string[]) {
    this.queue = argv.flatMap((a) => {
      const m = /^(--[a-z-]+)=(.*)$/s.exec(a);
      return m ? [m[1]!, m[2]!] : [a];
    });
  }
  next(): string | undefined {
    return this.queue.shift();
  }
  value(flag: string): string {
    const v = this.queue.shift();
    if (v === undefined || v === "" || v.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    return v;
  }
  optionalNumber(): number | undefined {
    return /^\d+$/.test(this.queue[0] ?? "") ? Number(this.queue.shift()) : undefined;
  }
}

async function runScan(argv: string[], io: Io, demo: boolean): Promise<number> {
  const args = new Args(argv);
  let days: number | undefined;
  let all = false;
  let dir: string | undefined;
  let project: string | undefined;
  let json = false;
  let card: string | undefined;
  let force = false;
  let details: number | undefined;
  let color = io.isTty && !io.env.NO_COLOR;
  for (let a = args.next(); a !== undefined; a = args.next()) {
    if (a === "--days") {
      const v = args.value(a);
      if (!/^[1-9]\d{0,5}$/.test(v)) throw new UsageError("--days needs a positive whole number");
      days = Number(v);
    } else if (a === "--all") all = true;
    else if (a === "--dir" && !demo) dir = args.value(a);
    else if (a === "--project") project = args.value(a);
    else if (a === "--json") json = true;
    else if (a === "--card") card = args.value(a);
    else if (a === "--force") force = true;
    else if (a === "--details") details = args.optionalNumber() ?? 10;
    else if (a === "--no-color") color = false;
    else throw new UsageError(`unknown ${a.startsWith("-") ? "option" : "command"}: ${a}`);
  }
  if (all && days !== undefined) throw new UsageError("use either --days or --all");
  const cardPath = card === undefined ? undefined : resolve(io.cwd, card);
  if (cardPath !== undefined && !force && !isReplaceable(cardPath)) {
    io.err(`pipefail: ${cardPath} exists and is not a pipefail card. Nothing was written; add --force to replace it.\n`);
    return 1;
  }

  const root = demo
    ? resolve(io.distDir, "..", "fixtures", "demo")
    : dir !== undefined
      ? resolve(io.cwd, dir)
      : defaultRoot(io.env, io.home);
  const window = demo || all ? null : (days ?? 30);
  const found = await scan({ root, days: window, ...(project !== undefined && { project }) });
  if (!found) {
    const hint = `No Claude Code transcripts at ${root}. Point --dir at a projects directory, or try: pipefail demo\n`;
    if (json) {
      io.err(hint);
      io.out(renderJson(emptyResult(window), details));
    } else io.out(hint);
    return 0;
  }

  io.out(json ? renderJson(found, details) : renderTerminal(found, { color, ...(details !== undefined && { details }) }));
  if (cardPath !== undefined) {
    const say = json ? io.err : io.out;
    if (found.check_runs.total === 0) say("No card written: there are no check runs to show.\n");
    else {
      writeFileSync(cardPath, renderCard(found));
      say(`${json ? "" : "\n"}Card written to ${cardPath}\n`);
    }
  }
  return 0;
}

function runCheck(argv: string[], io: Io): number {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args.length !== 1) throw new UsageError('check needs exactly one argument: pipefail check "npm test | tail"');
  const command = args[0]!;
  const runs = analyzeCommand(command);
  if (runs.length === 0) {
    io.out("No test, lint, typecheck or build run found in this command.\n");
    return 0;
  }
  for (const run of runs) {
    const status = isLost(run)
      ? `exit code LOST, hidden by ${hiddenBy(run.mask!)}`
      : run.optedOut
        ? "opted out (# pipefail: ok)"
        : run.mask
          ? "exit code printed, but not returned by the command"
          : "exit code seen";
    io.out(`${segmentLabel(run)} (${run.kind}): ${status}\n`);
  }
  const lost = runs.filter(isLost);
  if (lost.length === 0) return 0;
  const fix = suggestFix(command, runs);
  if (fix !== undefined) io.out(`\nRun this instead:\n${fix}\n`);
  else io.out(`\n${[...new Set(lost.map((run) => advice(run.mask!)))].join("\n")}\n`);
  return 1;
}

async function runHook(argv: string[], io: Io): Promise<number> {
  const [action, ...rest] = argv;
  if (action === "pre-tool-use" || action === "post-tool-use") {
    let input = "";
    try {
      input = await io.stdin();
    } catch {
      return 0; // fail open
    }
    const text = action === "pre-tool-use" ? preToolUse(input) : postToolUse(input);
    if (text !== "") io.out(`${text}\n`);
    return 0;
  }
  if (action !== "install" && action !== "uninstall") {
    throw new UsageError(action === undefined ? "hook needs an action: install or uninstall" : `unknown hook action: ${action}`);
  }

  const args = new Args(rest);
  let scope: Scope | undefined;
  let mode: Mode = "guard";
  let print = false;
  for (let a = args.next(); a !== undefined; a = args.next()) {
    if (a === "--global" || a === "--project" || a === "--local") {
      const wanted = a.slice(2) as Scope;
      if (scope !== undefined && scope !== wanted) throw new UsageError("use only one of --global, --project and --local");
      scope = wanted;
    } else if (a === "--mode" && action === "install") {
      const v = args.value(a);
      if (v !== "guard" && v !== "warn") throw new UsageError("--mode is guard or warn");
      mode = v;
    } else if (a === "--print" && action === "install") print = true;
    else throw new UsageError(`unknown option: ${a}`);
  }
  const ctx = { env: io.env, home: io.home, cwd: io.cwd, distDir: io.distDir, version: VERSION };
  const target = scope ?? "global";
  const outcome =
    action === "uninstall" ? uninstallHook(target, ctx) : print ? printHook(target, mode, ctx) : installHook(target, mode, ctx);
  (outcome.code === 0 ? io.out : io.err)(`${outcome.message}\n`);
  return outcome.code;
}

/** Run the CLI and return its exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  try {
    const [first, ...rest] = argv;
    const isHelp = (a: string | undefined): boolean => a === "--help" || a === "-h";
    if (isHelp(first) || first === "help" || (first !== "check" && rest.some(isHelp)) || (first === "check" && isHelp(rest[0]))) {
      io.out(HELP);
      return 0;
    }
    if (first === "--version" || first === "-v" || first === "-V") {
      io.out(`${VERSION}\n`);
      return 0;
    }
    if (first === "check") return runCheck(rest, io);
    if (first === "hook") return await runHook(rest, io);
    if (first === "demo") return await runScan(rest, io, true);
    return await runScan(first === "scan" ? rest : argv, io, false);
  } catch (error) {
    const usage = error instanceof UsageError;
    io.err(`pipefail: ${error instanceof Error ? error.message : String(error)}\n${usage ? "Try: pipefail --help\n" : ""}`);
    return usage ? 2 : 1;
  }
}
