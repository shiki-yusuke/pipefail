import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { analyzeCommand } from "../../src/shell/analyze.js";
import { classifySegment } from "../../src/shell/classify.js";
import { suggestFix } from "../../src/shell/fix.js";
import { joinLines, splitCommand } from "../../src/shell/split.js";
import { baseName, isAssignment, shellWords } from "../../src/shell/words.js";
import { tempDir, write } from "../helpers.js";

const filters = {
  cat: "",
  sort: "",
  uniq: "-c",
  wc: "-l",
  cut: "-c 1-5",
  tr: "a-z A-Z",
  nl: "",
  column: "-t",
  fold: "-w 12",
  tail: "-2",
  tee: "check.log",
  sed: "'s/x/y/'",
  head: "-2",
  grep: "x",
  egrep: "'x|missing'",
  fgrep: "x",
  rg: "x",
  awk: "'NR == 1 { print; exit }'",
  less: "",
  more: "",
};
const filterNames = new Set(Object.keys(filters));
const fakePrograms = new Set(["npm", "npx", "tsc", "uv", "timeout", "vitest", "pytest", "eslint", "cargo"]);
const shellCommands = new Set(["cd", "echo", "pwd"]);
const systemPrograms = new Set(["ls", "ps"]);
const systemPath = ["/usr/bin", "/bin"];

const fixture: { cases: [string, unknown][] } = JSON.parse(
  readFileSync(new URL("../fixtures/main-verdicts.json", import.meta.url), "utf8"),
);
const synthetic = [
  ...Object.entries(filters).map(([name, args]) => `npm test | ${name} ${args}`.trimEnd()),
  "cd a && npm test | tail",
  "cd a && tsc --noEmit | head && ls",
  "echo ready; npm test | tail",
  "pwd\nnpm test | tail",
  "cd a; npm test | head",
  "# Before the check\nnpm test | head # After the check",
  "npm test | tail && echo ready",
  "npm test | head && ls",
  "tsc --noEmit | tail && npm test | sort",
  "tsc --noEmit | head && vitest run | grep x",
  "npm test && npm run lint | head",
  "tsc --noEmit | head && pytest -q && npm test | tail",
  "tsc --noEmit | head && eslint . | grep x && cargo test | head",
  "npm test 2>&1 | head",
  "npm test 2>/dev/null | head",
  "npm test < /dev/null | head",
  'CI=1 npm test | LC_ALL=C /usr/bin/grep x',
  "npm test \\\n  2>&1 | \\\n  head",
  "npm test |\n  tail",
  "npm test | tail;",
  "ps | grep x; npm test | head",
];

const fakeCheck = `#!/bin/sh
printf '%s\\n' "$0 $*" >> "$CALL_LOG"
calls=$(wc -l < "$CALL_LOG")
printf '%s\\n' 'x check output' 'another line' '# pipefail: ok'
if [ "$calls" -eq "$FAIL_AT" ]; then
  exit 7
fi
exit 0
`;

type Plan = { directories: Set<string> } | { excluded: "unsafe" | "missing"; reason: string };

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Inspect an input before running it and its rewrite, whose added commands are generated locally. */
function planExecution(command: string): Plan {
  const directories = new Set<string>();
  if (command.includes("..")) return { excluded: "unsafe", reason: "contains '..'" };
  for (const [, path] of joinLines(command).matchAll(/(?:^|[\s"'=<>;&|])(\/[^\s"'<>;&|]*)/g)) {
    if (path !== "/dev/null" && !path!.startsWith("/usr/bin/")) {
      return { excluded: "unsafe", reason: "absolute path outside /dev/null or /usr/bin/" };
    }
  }

  let missingFilter: string | undefined;
  for (const { text } of splitCommand(command)) {
    const args = shellWords(text);
    const index = args.findIndex((word) => !isAssignment(word));
    const name = args[index] ?? "";
    if (fakePrograms.has(name) && classifySegment(text) !== undefined) continue;
    if (shellCommands.has(name)) {
      const target = args[index + 1];
      if (name === "cd" && target !== undefined && /^[A-Za-z0-9_.][A-Za-z0-9_./-]*$/.test(target)) {
        directories.add(target);
      }
      continue;
    }
    const base = baseName(name);
    if (name === base || name === `/usr/bin/${base}`) {
      if (systemPrograms.has(base)) continue;
      if (filterNames.has(base)) {
        const paths = name === base ? systemPath.map((directory) => join(directory, base)) : [name];
        if (!paths.some(executable)) missingFilter ??= name;
        continue;
      }
    }
    return { excluded: "unsafe", reason: `program outside the test allowlist: ${name}` };
  }
  if (missingFilter !== undefined) return { excluded: "missing", reason: `filter unavailable: ${missingFilter}` };
  return { directories };
}

function bashRunner(directories: Iterable<string>) {
  const root = tempDir();
  const bin = join(root, "bin");
  const cwd = join(root, "work");
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const calls = join(root, "calls");
  mkdirSync(home);
  mkdirSync(tmp);
  for (const name of fakePrograms) chmodSync(write(join(bin, name), fakeCheck), 0o755);

  return (command: string, failAt: number) => {
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(cwd);
    for (const directory of directories) mkdirSync(join(cwd, directory), { recursive: true });
    write(calls, "");
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", command], {
      cwd,
      input: "",
      timeout: 10_000,
      encoding: "utf8",
      env: {
        PATH: [bin, ...systemPath].join(":"),
        HOME: home,
        TMPDIR: tmp,
        LC_ALL: "C",
        TERM: "dumb",
        CALL_LOG: calls,
        FAIL_AT: String(failAt),
      },
    });
    if (result.error) throw result.error;
    if (result.status === null) throw new Error(`Bash ended with signal ${result.signal}`);
    const called = readFileSync(calls, "utf8").split("\n").slice(0, -1).map((line) => line.replace(`${bin}/`, ""));
    return { status: result.status, called, stderr: result.stderr };
  };
}

const bashTest = test.skipIf(process.platform === "win32");

bashTest("Bash returns exactly the injected status for each suggested check", () => {
  const inputs = [
    ...fixture.cases.map(([command]) => ({ command, synthetic: false })),
    ...synthetic.map((command) => ({ command, synthetic: true })),
  ];
  const exclusions: string[] = [];
  let ranSynthetic = 0;
  let ranFixture = 0;
  for (const input of inputs) {
    const { command } = input;
    const fix = suggestFix(command, analyzeCommand(command));
    if (fix === undefined) continue;
    const label = command.replaceAll("\n", "\\n").slice(0, 80);
    const plan = planExecution(command);
    if ("excluded" in plan) {
      if (input.synthetic) expect(plan.excluded, `${label}: ${plan.reason}`).toBe("missing");
      exclusions.push(`${label}: ${plan.reason}`);
      continue;
    }

    const run = bashRunner(plan.directories);
    const control = run(fix, 0);
    if (!input.synthetic && control.status !== 0) {
      exclusions.push(`${label}: fixture control exited ${control.status}`);
      continue;
    }
    expect(control.status, `${label}: ${control.stderr}`).toBe(0);
    const { called } = run(command, 0);
    expect(called.length, label).toBeGreaterThan(0);
    expect(control.called, label).toEqual(called);
    for (let n = 1; n <= called.length; n++) {
      const failure = run(fix, n);
      expect(failure.status, `${label} (FAIL_AT=${n}): ${failure.stderr}`).toBe(7);
    }
    if (input.synthetic) ranSynthetic++;
    else ranFixture++;
  }
  console.log(`ran ${ranSynthetic + ranFixture} suggestions (${ranFixture} from the fixture), excluded ${exclusions.length}`);
  for (const exclusion of exclusions) console.log(exclusion);
  expect(ranSynthetic).toBeGreaterThanOrEqual(35);
  expect(ranFixture).toBeGreaterThanOrEqual(10);
}, 120_000);

bashTest("the Bash runner catches a rewrite that loses a failing check", () => {
  const run = bashRunner([]);
  const badFix = "set -o pipefail; npm test | tail || echo SUCCESS";
  expect(run(badFix, 0)).toMatchObject({ status: 0, called: ["npm test"] });
  expect(run(badFix, 1)).toMatchObject({ status: 0, called: ["npm test"] });
});
