import { expect, test } from "vitest";
import * as analyzer from "../../src/shell/analyze.js";
import { suggestFix } from "../../src/shell/fix.js";
import { cli } from "../helpers.js";

// Deep enough to overflow the stack wherever the scanner recurses into it.
const nested = "$(".repeat(7000);
const hook = (command: string) =>
  cli(["hook", "pre-tool-use"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }) });

test.each([
  ["a heredoc", `cat <<'E'\n${nested}\nE\nnpm test | head`],
  ["a heredoc with a no-break space", `cat <<'E'\n${String.fromCharCode(0xa0)}${nested}\nE\nnpm test | head`],
])("the hook prints nothing when the rewrite fails on %s", async (_name, command) => {
  const runs = analyzer.analyzeCommand(command);
  expect(runs.some(analyzer.isLost)).toBe(true);
  expect(() => suggestFix(command, runs)).toThrow(RangeError);
  expect(await hook(command)).toEqual({ code: 0, out: "", err: "" });
});

// The analysis and the rewrite can read these, so the limit on suggestions must not fail on them.
test.each([
  ["a heredoc", `cat <<'E'\n${nested}\nE\nnpm test | tail`],
  ["quotes that joining lines takes for a comment", `[[ # '\n${nested}' ]]; npm test | tail`],
  ["a comment that joining lines uncovers", `npm test | tail\\\n# ${nested}`],
  ["parentheses after a << that joining lines completes", `npm test | tail <\\\n<E\\\n# ${"(".repeat(14_000)}`],
  ["parentheses after a quoted <<", `npm test | tail '<<'\\\n# ${"(".repeat(14_000)}`],
])("the hook still denies, without a rewrite, deep nesting in %s", async (_name, command) => {
  const { code, out } = await hook(command);
  expect(code).toBe(0);
  const decision = JSON.parse(out).hookSpecificOutput;
  expect(decision.permissionDecision).toBe("deny");
  expect(decision.permissionDecisionReason).not.toContain("Run this instead");
});

test.each([
  'for p in missing-project.json tsconfig.json; do tsc --noEmit -p "$p" | tail -1; done',
  "npm test | tail; if [ $? -eq 0 ]; then echo OK; fi",
  'rc=0; npm test | tail || exit "$rc"',
  "npm test | tail || echo SUCCESS",
  "trap 'exit 0' EXIT; npm test | tail",
  "npm test | exec cat",
  "npm test | tail & true || wait $!",
  // pipefail does not recognise the first check in these two.
  "/bin/sh -c 'python3 -B -m unittest missing_test'; node --test /dev/null | tail",
  "python3 -B -munittest missing_test | tail && node --test /dev/null | head",
  "node --test /dev/null | sort -c",
])("denies without a rewrite: %s", async (command) => {
  const runs = analyzer.analyzeCommand(command);
  expect(runs.some(analyzer.isLost)).toBe(true);
  expect(suggestFix(command, runs)).toBeUndefined();

  const { code, out } = await hook(command);
  expect(code).toBe(0);
  const decision = JSON.parse(out).hookSpecificOutput;
  expect(decision.permissionDecision).toBe("deny");
  expect(decision.permissionDecisionReason).toContain("Write the output to a file");
  expect(decision.permissionDecisionReason).not.toContain("Run this instead");
});

test.each([
  ["whitespace", "npm test | head # note" + String.fromCharCode(0xa0)],
  ["operator", "npm test |& tail"],
  ["operator", "echo OK || echo fallback; npm test | tail"],
  ["operator", "echo OK & npm test | tail"],
  ["trailing operator", "npm test | tail |"],
  ["trailing operator", "npm test | tail &&"],
  ["word", "npm test -- $(git diff --name-only) | tail"],
  ["word", 'npm test -- "$L" | head'],
  ["word", "npm test -- ~/src | tail"],
  ["word", "npm run lint | tail && echo $PIPESTATUS && npm test | head"],
  ["word", "npm test | grep a\\|b"],
  // The splitter reads these unlike Bash, which runs `tail` after `||`, or `exit 0`.
  ["operator", "npm test |\\\n| tail"],
  ["operator", "npm test | tail\\\n# ; exit 0"],
  ["word", "npm test | tail \\;#x; exit 0"],
  ["word", "npm test | tail \\&#x; exit 0"],
  ["word", "npm test | cat [[ # '\necho OK # ' ]]"],
  // Bash can turn these into `python3 -m unittest`, a check that pipefail does not recognise here.
  ["word", "python3 -m {unittest,x} && npm test | tail"],
  ["word", "python3 -m unittes? && npm test | tail"],
  ["word", 'python3 -m "unit\\\ntest" && npm test | tail'],
  ["word", "python3 -m unit${TMPDIR}test && npm test | tail"],
  ["word", 'python3 -m "unit$TMPDIR"test && npm test | tail'],
  ["redirection", "cat <<EOF > f\nx\nEOF\nnpm test | tail"],
  ["redirection", "echo ok <<< ok; npm test | tail"],
  ["redirection", "echo ok >| log; npm test | tail"],
  ["name", "FOO=1; npm test | tail"],
  ["name", "> out echo OK; npm test | tail"],
  ["name", '"npm" test | tail'],
  ["name", "n\\pm test | tail"],
  ["name", "{exec,/bin/echo} ok; npm test | tail"],
  ["name", '"./my app/setup" && npm test | tail'],
  ["program", "exec npm test | head"],
  ["program", "time npm test | tail"],
  ["program", "source x; npm test | tail"],
  ["program", "set -e; npm test | tail"],
  ["program before the last chain", "git status; npm test | tail"],
  ["program before the last chain", "./setup.sh\nnpm test | tail"],
  ["pipe before the last chain", "echo x | grep x; npm test | tail"],
  ["pipe", "npm test | tail && git log | head"],
  ["pipe", "echo x | grep x && npm test | tail"],
  ["filter", "npm test | head | acme-filter"],
  ["filter", "npm test | sort -C"],
  ["filter", "npm test | sort -cu"],
  ["filter", "npm test | LC_ALL=C /usr/bin/sort -u '-rc'"],
  ["filter", "npm test | sort --check"],
  ["filter", "npm test | sort --check=quiet"],
  ["filter", "npm test | sort --ch"],
])("rejects a disallowed %s: %s", (_rule, command) => {
  const runs = analyzer.analyzeCommand(command);
  expect(runs.some((run) => analyzer.isLost(run) && run.mask?.type === "pipe")).toBe(true);
  expect(suggestFix(command, runs)).toBeUndefined();
});

// These are also rejected by the existing rewrite or its reanalysis.
test.each([
  "npm test | rc=0",
  "npm run lint | tail; npm test | tail",
])("rejects a form with multiple reasons to withhold a rewrite: %s", (command) => {
  expect(suggestFix(command, analyzer.analyzeCommand(command))).toBeUndefined();
});

test.each([
  "echo ready; npm test | tail",
  "pwd\nnpm test | tail",
  "# before the check\nnpm test | head # after the check",
  'cd "my app" && npm test | tail',
  "cd app && npm test 2>&1 | tail -20",
  "CI=1 npx vitest run | tail -5",
  "./node_modules/.bin/vitest run | tail -5",
  "npm test | tail -20",
  "npm test | sort -u | tail",
  "./setup.sh && git status && npm test | tail",
  "npm test | tail && git push",
  "npm test | tail;",
  "npm test | tail\n",
  'CI="on tap" npm test -- x"y z" | /usr/bin/tail',
  "npm\ttest -- 'quoted $L and (date)' \"a \\\"b\\\" \\$L\" | tail",
  'echo ok &>> "out log"; npm test < /dev/null 2> /dev/null | head',
])("offers a rewrite: %s", (command) => {
  expect(suggestFix(command, analyzer.analyzeCommand(command))).toBeDefined();
});

test("returns within one second for 16,384-character inputs", () => {
  const prefix = "npm test | tail ";
  const remaining = 16_384 - prefix.length;
  const start = performance.now();
  for (const suffix of [
    '"' + "x".repeat(remaining - 1),
    "\\".repeat(remaining - 2) + " $",
    "a ".repeat((remaining - 2) / 2) + "a$",
  ]) {
    const command = prefix + suffix;
    expect(command).toHaveLength(16_384);
    const runs = analyzer.analyzeCommand(command);
    expect(runs.some(analyzer.isLost)).toBe(true);
    expect(suggestFix(command, runs)).toBeUndefined();
  }
  expect(performance.now() - start).toBeLessThan(1_000);
}, 1_000);
