import type { CheckKind, CheckRun } from "../shell/analyze.js";

export interface OutputVerdict {
  verdict: "pass" | "fail" | "unknown";
  /** For example `vitest: 3 failed, 217 passed`. */
  summary?: string;
}

interface Format {
  name: string;
  /** The kinds for which a success summary in this format counts as a pass. */
  kinds: CheckKind[];
  /** Undefined when the text holds no summary in this format. */
  read(text: string, run: { kind: CheckKind; command: string }): OutputVerdict | undefined;
}

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

const all = (text: string, re: RegExp): RegExpMatchArray[] => [...text.matchAll(re)];
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Add up `<n> <word>` pairs over all given lines. */
function tally(lines: string[], word: string): number {
  const re = new RegExp(`(\\d+) ${word}`, "g");
  return lines.reduce((sum, line) => sum + all(line, re).reduce((s, m) => s + Number(m[1]), 0), 0);
}

/** The shared shape of test runners: failures win, a pass needs at least one passed test. */
function counts(failed: number, passed: number, failWord = "failed"): OutputVerdict {
  const parts = [failed > 0 ? `${failed} ${failWord}` : "", passed > 0 ? `${passed} passed` : ""];
  const summary = parts.filter(Boolean).join(", ");
  if (failed > 0) return { verdict: "fail", summary };
  return passed > 0 ? { verdict: "pass", summary } : { verdict: "unknown" };
}

const vitest: Format = {
  name: "vitest",
  kinds: ["test"],
  read(text) {
    const lines = (label: string) =>
      all(text, new RegExp(`^[ \\t]*${label}  +(\\d+ (?:failed|passed|skipped|todo|expected fail).*)$`, "gm")).map((m) => m[1]!);
    const tests = lines("Tests");
    const files = lines("Test Files");
    const errors = tally(all(text, /^[ \t]*Errors  +\d+ errors?\s*$/gm).map((m) => m[0]), "error");
    if (tests.length + files.length === 0) return undefined;
    const byTest = counts(tally(tests, "failed"), tally(tests, "passed"));
    if (byTest.verdict === "fail") return byTest;
    const byFile = counts(tally(files, "failed"), tally(files, "passed"));
    if (byFile.verdict === "fail") return { verdict: "fail", summary: `${byFile.summary} (files)` };
    if (errors > 0) return { verdict: "fail", summary: plural(errors, "unhandled error") };
    if (tests.length > 0) return byTest;
    return byFile.verdict === "pass" ? { ...byFile, summary: `${byFile.summary} (files)` } : byFile;
  },
};

const jest: Format = {
  name: "jest",
  kinds: ["test"],
  read(text) {
    const tests = all(text, /^[ \t]*Tests:\s+(.*\d+ total)\s*$/gm).map((m) => m[1]!);
    const suites = all(text, /^[ \t]*Test Suites:\s+(.*\d+ total)\s*$/gm).map((m) => m[1]!);
    if (tests.length + suites.length === 0) return undefined;
    const byTest = counts(tally(tests, "failed"), tally(tests, "passed"));
    const failedSuites = tally(suites, "failed");
    if (byTest.verdict !== "fail" && failedSuites > 0) {
      return { verdict: "fail", summary: `${plural(failedSuites, "suite")} failed` };
    }
    return byTest;
  },
};

const pytest: Format = {
  name: "pytest",
  kinds: ["test"],
  read(text) {
    const word = "(?:failed|passed|skipped|errors?|xfailed|xpassed|warnings?|deselected|rerun|subtests passed)";
    const re = new RegExp(`^=*[ \\t]*(\\d+ ${word}(?:, \\d+ ${word})*) in \\d[\\d.]*s\\b.*$`, "gm");
    const lines = all(text, re).map((m) => m[1]!);
    if (lines.length === 0) {
      const failed = all(text, /^FAILED \S+::\S+/gm).length;
      return failed > 0 ? { verdict: "fail", summary: `${failed} failed` } : undefined;
    }
    const failed = tally(lines, "failed");
    const errors = tally(lines, "errors?");
    if (errors > 0) {
      const passed = tally(lines, "passed");
      const parts = [failed ? `${failed} failed` : "", plural(errors, "error"), passed ? `${passed} passed` : ""];
      return { verdict: "fail", summary: parts.filter(Boolean).join(", ") };
    }
    return counts(failed, tally(lines, "passed"));
  },
};

const unittest: Format = {
  name: "unittest",
  kinds: ["test"],
  read(text) {
    const failed = /^FAILED \(((?:(?:failures|errors|skipped|expected failures|unexpected successes)=\d+(?:, )?)+)\)\s*$/m.exec(text);
    if (failed) return { verdict: "fail", summary: failed[1]! };
    const ran = /^Ran (\d+) tests? in [\d.]+s\s+OK(?: \(.*\))?\s*$/m.exec(text);
    if (!ran) return undefined;
    return Number(ran[1]) > 0 ? { verdict: "pass", summary: `${plural(Number(ran[1]), "test")} OK` } : { verdict: "unknown" };
  },
};

function goTest(allowBare: boolean): Format {
  return {
    name: "go test",
    kinds: ["test"],
    read(text) {
      const failedPackages = all(text, /^FAIL\s+\S+\s+(?:[\d.]+s|\[(?:build|setup) failed\])\s*$/gm).length;
      const failedTests = all(text, /^[ \t]*--- FAIL: /gm).length;
      const ok = all(text, /^ok\s+\S+\s+(?:[\d.]+s|\(cached\))/gm).length;
      const context = allowBare || failedPackages + failedTests + ok > 0;
      const bare = context ? /^(PASS|FAIL)\s*$/m.test(text) : false;
      if (failedTests > 0) return { verdict: "fail", summary: `${plural(failedTests, "test")} failed` };
      if (failedPackages > 0) return { verdict: "fail", summary: `${plural(failedPackages, "package")} failed` };
      if (bare && /^FAIL\s*$/m.test(text)) return { verdict: "fail", summary: "FAIL" };
      if (ok > 0) return { verdict: "pass", summary: `${plural(ok, "package")} ok` };
      return bare ? { verdict: "pass", summary: "PASS" } : undefined;
    },
  };
}

const cargoTest: Format = {
  name: "cargo test",
  kinds: ["test"],
  read(text) {
    const lines = all(text, /^test result: (ok|FAILED)\. \d+ passed; \d+ failed;?.*$/gm);
    if (lines.length === 0) return undefined;
    const texts = lines.map((m) => m[0]);
    const result = counts(tally(texts, "failed"), tally(texts, "passed"));
    if (result.verdict !== "fail" && lines.some((m) => m[1] === "FAILED")) return { verdict: "fail", summary: "FAILED" };
    return result;
  },
};

const nodeTest: Format = {
  name: "node:test",
  kinds: ["test"],
  read(text) {
    const sum = (word: string): number | undefined => {
      const found = all(text, new RegExp(`^(?:#|ℹ) ${word} (\\d+)\\s*$`, "gm"));
      return found.length === 0 ? undefined : found.reduce((s, m) => s + Number(m[1]), 0);
    };
    const failed = sum("fail");
    const cancelled = sum("cancelled") ?? 0;
    if (failed === undefined) return undefined; // `pass 5` alone does not say nothing failed
    return counts(failed + cancelled, sum("pass") ?? 0);
  },
};

const mocha: Format = {
  name: "mocha",
  kinds: ["test"],
  read(text) {
    const passing = all(text, /^[ \t]*\d+ passing(?: \([\w. ]+\))?\s*$/gm).map((m) => m[0]);
    const failing = all(text, /^[ \t]*\d+ failing\s*$/gm).map((m) => m[0]);
    if (passing.length + failing.length === 0) return undefined;
    return counts(tally(failing, "failing"), tally(passing, "passing"));
  },
};

const rspec: Format = {
  name: "rspec",
  kinds: ["test"],
  read(text) {
    const lines = all(text, /^[ \t]*(\d+) examples?, (\d+) failures?(?:, .*)?$/gm);
    if (lines.length === 0) return undefined;
    const examples = lines.reduce((s, m) => s + Number(m[1]), 0);
    const failures = lines.reduce((s, m) => s + Number(m[2]), 0);
    const outside = tally(lines.map((m) => m[0]), "errors? occurred");
    if (failures === 0 && outside > 0) return { verdict: "fail", summary: `${plural(outside, "error")} outside of examples` };
    return counts(failures, examples - failures);
  },
};

/** `Found 3 errors.` is shared by tsc, ruff and biome. `rest` is what else may follow the count. */
function foundErrors(text: string, rest: string): number {
  const re = new RegExp(`^[ \\t]*Found (\\d+) errors?${rest}[ \\t]*$`, "gm");
  return all(text, re).reduce((s, m) => s + Number(m[1]), 0);
}

const tsc: Format = {
  name: "tsc",
  kinds: ["typecheck"],
  read(text) {
    // `src/a.ts(3,5): error TS2322:` or a line that starts with `error TS5023:`. The bare
    // words `error TS2322:` also turn up in test names and commit messages.
    const lines = all(text, /\S\(\d+,\d+\): error TS\d+:|^[ \t]*error TS\d+:/gm).length;
    const n = lines || foundErrors(text, "(?:\\.| in \\d+ files?\\.| in \\S.*:\\d+)");
    return n > 0 ? { verdict: "fail", summary: plural(n, "error") } : undefined;
  },
};

const eslint: Format = {
  name: "eslint",
  kinds: ["lint"],
  read(text) {
    const lines = all(text, /✖ \d+ problems? \((\d+) errors?, (\d+) warnings?\)/g);
    if (/^ESLint found too many warnings/m.test(text)) return { verdict: "fail", summary: "too many warnings" };
    if (lines.length === 0) return undefined;
    const errors = lines.reduce((s, m) => s + Number(m[1]), 0);
    const warnings = lines.reduce((s, m) => s + Number(m[2]), 0);
    return { verdict: errors > 0 ? "fail" : "pass", summary: `${plural(errors, "error")}, ${plural(warnings, "warning")}` };
  },
};

const ruff: Format = {
  name: "ruff",
  kinds: ["lint"],
  read(text) {
    const fixed = all(text, /^Found \d+ errors? \(\d+ fixed, (\d+) remaining\)/gm);
    const n = foundErrors(text, "\\.") + fixed.reduce((s, m) => s + Number(m[1]), 0);
    if (n > 0) return { verdict: "fail", summary: plural(n, "error") };
    if (/^All checks passed!\s*$/m.test(text)) return { verdict: "pass", summary: "all checks passed" };
    return fixed.length > 0 ? { verdict: "pass", summary: "0 errors remaining" } : undefined;
  },
};

const mypy: Format = {
  name: "mypy",
  kinds: ["typecheck"],
  read(text) {
    const n = foundErrors(text, " in \\d+ files? \\(.*\\)");
    if (n > 0) return { verdict: "fail", summary: plural(n, "error") };
    return /^Success: no issues found in \d+ source files?/m.test(text) ? { verdict: "pass", summary: "no issues" } : undefined;
  },
};

const pyright: Format = {
  name: "pyright",
  kinds: ["typecheck"],
  read(text, { kind, command }) {
    // `3 errors, 1 warning` could come from anything else.
    if (kind !== "typecheck" && !/\bpyright\b/.test(command)) return undefined;
    const lines = all(text, /^[ \t]*(\d+) errors?, (\d+) warnings?(?:, \d+ (?:informations?|notes?))?\s*$/gm);
    if (lines.length === 0) return undefined;
    const errors = lines.reduce((s, m) => s + Number(m[1]), 0);
    return { verdict: errors > 0 ? "fail" : "pass", summary: plural(errors, "error") };
  },
};

const biome: Format = {
  name: "biome",
  kinds: ["lint"],
  read(text) {
    const n = foundErrors(text, "\\.");
    return n > 0 ? { verdict: "fail", summary: plural(n, "error") } : undefined;
  },
};

const rustc: Format = {
  name: "rustc",
  kinds: ["build"],
  read(text) {
    return /^error(?:\[E\d+\]|: could not compile)/m.test(text) ? { verdict: "fail", summary: "compile error" } : undefined;
  },
};

const TEST_FORMATS = [vitest, jest, pytest, unittest, goTest(false), cargoTest, nodeTest, mocha, rspec];
/** Used when the tool does not say which runner is behind it (`npm test`, `make lint`, ...). */
const EVERY_FORMAT = [...TEST_FORMATS, tsc, eslint, ruff, mypy, pyright, biome, rustc];

/** Tools with one known output format; a summary in another format is not theirs. */
const BY_TOOL: Record<string, Format[]> = {
  vitest: [vitest], jest: [jest], pytest: [pytest], unittest: [unittest], "go test": [goTest(true)],
  "cargo test": [cargoTest, rustc], "cargo nextest": [rustc], "node --test": [nodeTest], mocha: [mocha], rspec: [rspec],
  tsc: [tsc], tsgo: [tsc], "vue-tsc": [tsc], mypy: [mypy], pyright: [pyright],
  eslint: [eslint], ruff: [ruff], biome: [biome],
  "cargo check": [rustc], "cargo clippy": [rustc], "cargo build": [rustc],
};

/** Tools that start another one, so that a summary names the runner behind them: `npm test`, `scripts/test.sh`. */
const RUNS_ANOTHER = /^(?:npm|pnpm|yarn|bun|deno|turbo|nx|lerna|make|just|tox|nox|mvn|gradle|dotnet|rake|rails)\b|\//;

function summaryName(format: Format, tool: string): string {
  if (Object.hasOwn(BY_TOOL, tool)) return format.name;
  // `Found 3 errors.` belongs to several tools, so it does not tell which one ran.
  return RUNS_ANOTHER.test(tool) && !/^(tsc|ruff|mypy|biome)$/.test(format.name) ? format.name : tool;
}

/**
 * A failure in a format of the run's own kind wins. Then a pass of that kind; and only
 * without either does a failure in a format of another kind count (`npm test` that
 * stops at its type check).
 */
function readFormats(formats: Format[], run: { kind: CheckKind; tool: string; command: string }, raw: string): OutputVerdict {
  const text = stripAnsi(raw).replace(/\r/g, "");
  const known = Object.hasOwn(BY_TOOL, run.tool);
  let pass: OutputVerdict | undefined;
  let foreign: OutputVerdict | undefined;
  for (const format of formats) {
    const found = format.read(text, run);
    if (!found || found.verdict === "unknown") continue;
    const own = known || format.kinds.includes(run.kind);
    const result = { verdict: found.verdict, summary: `${summaryName(format, run.tool)}: ${found.summary}` };
    if (found.verdict === "fail") {
      if (own) return result;
      foreign ??= result;
    } else if (own) pass ??= result;
  }
  return pass ?? foreign ?? { verdict: "unknown" };
}

/** What the output of one check run says. Anything but a well-known summary is `unknown`. */
export function parseCheckOutput(kind: CheckKind, tool: string, text: string, command = tool): OutputVerdict {
  return readFormats(Object.hasOwn(BY_TOOL, tool) ? BY_TOOL[tool]! : EVERY_FORMAT, { kind, tool, command }, text);
}

const EXIT_ECHO = /\bexit[ _-]?(?:code)?\s*[=:]\s*(\d+)/gi;

/**
 * Verdicts for all runs of one command, which share one output. A run whose exit code
 * was seen is not judged by its output: the harness knows better.
 * Being conservative about who a failure belongs to:
 * - with several kinds in the command, a run only reads formats of its own kind;
 * - with several runs of one kind, a failure is charged to one of them.
 * Echoed exit codes count when there is exactly one per run, and only for runs whose
 * own status they show (after `check | tail`, `$?` is the status of `tail`).
 */
export function judgeRuns(runs: CheckRun[], text: string): OutputVerdict[] {
  const mixed = new Set(runs.map((r) => r.kind)).size > 1;
  const echoes = all(stripAnsi(text), EXIT_ECHO).map((m) => Number(m[1]));
  const failedKinds = new Set<CheckKind>();
  return runs.map((run, i) => {
    if (run.mask === null) return { verdict: "unknown" };
    let result: OutputVerdict;
    if (mixed && !Object.hasOwn(BY_TOOL, run.tool)) {
      const own = EVERY_FORMAT.filter((f) => f.kinds.includes(run.kind));
      result = readFormats(own, { kind: run.kind, tool: run.tool, command: run.segment }, text);
    } else result = parseCheckOutput(run.kind, run.tool, text, run.segment);

    const code = echoes.length === runs.length && run.exitPrinted ? echoes[i] : undefined;
    if (code !== undefined && result.verdict !== "fail") {
      if (code !== 0) return { verdict: "fail", summary: `${run.tool}: exit code ${code}` };
      if (result.verdict === "unknown") return { verdict: "pass", summary: `${run.tool}: exit code 0` };
    }
    if (result.verdict === "fail") {
      if (failedKinds.has(run.kind)) return { verdict: "unknown" };
      failedKinds.add(run.kind);
    }
    return result;
  });
}
