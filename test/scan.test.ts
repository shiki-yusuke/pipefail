import { chmodSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { scan } from "../src/scan.js";
import { defaultRoot, discover } from "../src/transcript/discover.js";
import { call, newId, result, run, say, tempDir, transcript, write } from "./helpers.js";

const FAILED = "      Tests  1 failed | 4 passed (5)";
const PASSED = "      Tests  5 passed (5)";

async function scanLines(...lines: string[]) {
  const root = tempDir();
  write(join(root, "proj/a.jsonl"), transcript(...lines));
  return (await scan({ root, days: 30 }))!;
}

describe("discover", () => {
  test("root: CLAUDE_CONFIG_DIR, then the home directory", () => {
    expect(defaultRoot({ CLAUDE_CONFIG_DIR: "/cfg" }, "/home/u")).toBe(join("/cfg", "projects"));
    expect(defaultRoot({}, "/home/u")).toBe(join("/home/u", ".claude", "projects"));
  });

  test("filters by age and path, and tells sessions from subagents", () => {
    const root = tempDir();
    write(join(root, "p1/a.jsonl"), "", 1);
    write(join(root, "p1/a/subagents/agent-1.jsonl"), "", 2);
    write(join(root, "second/b.jsonl"), "", 40);
    write(join(root, "second/notes.txt"), "");
    const names = (days: number | null, project?: string) =>
      discover({ root, days, ...(project && { project }) })!.map((f) => [f.project, f.isSession]);
    expect(names(30)).toEqual([["p1", false], ["p1", true]]);
    expect(names(null)).toEqual([["second", true], ["p1", false], ["p1", true]]);
    expect(names(null, "second")).toEqual([["second", true]]);
  });

  test("--project looks at the project directory only", () => {
    const root = join(tempDir(), "outer-name");
    write(join(root, "p1/needle.jsonl"), "");
    write(join(root, "p1/a/needle/agent.jsonl"), "");
    write(join(root, "p2-needle/b.jsonl"), "");
    write(join(root, "loose-needle.jsonl"), "");
    const found = (project: string) => discover({ root, days: null, project })!.map((f) => f.project);
    expect(found("needle")).toEqual(["p2-needle"]);
    expect(found("outer-name")).toEqual([]);
  });

  test("a missing root is undefined, not an error", async () => {
    expect(discover({ root: join(tempDir(), "nope"), days: 30 })).toBeUndefined();
    expect(await scan({ root: join(tempDir(), "nope"), days: 30 })).toBeUndefined();
  });
});

describe("scan categories", () => {
  test("seen, printed and lost, with output verdicts", async () => {
    const r = await scanLines(
      run("npm test", PASSED),
      run("npm test", `Exit code 1\n${FAILED}`, true),
      run("npx tsc --noEmit", "Exit code 2", true),
      run('npm test; echo "exit=$?"', "exit=0"),
      run("npm test | tail -1", PASSED),
      run("npm test | tail -1", FAILED),
      run("npm test | grep x", ""),
      run("npm run lint || true", ""),
      run("ls -la", "a"),
    );
    expect(r.shell_commands).toBe(9);
    expect(r.sessions).toBe(1);
    expect(r.check_runs).toEqual({
      total: 8,
      by_kind: { test: 6, typecheck: 1, lint: 1, build: 0 },
      no_result: 0,
      seen: { total: 3, failed: 2 },
      printed: { total: 1 },
      opted_out: { total: 0 },
      lost: {
        total: 4,
        by_mask: { "pipe:tail": 2, "pipe:grep": 1, "or:true": 1 },
        output_pass: 1,
        output_fail: 1,
        output_unknown: 2,
        silent_failures: 1,
        fail_then_claimed_pass: 0,
      },
    });
  });

  test("two check runs in one command count twice", async () => {
    const r = await scanLines(run("npx tsc | tail; npx vitest run | tail", `a.ts(1,1): error TS1: x\n${PASSED}`));
    expect(r.shell_commands).toBe(1);
    expect(r.check_runs.total).toBe(2);
    expect(r.check_runs.lost).toMatchObject({ output_fail: 1, output_pass: 1 });
  });

  test("a failure the harness already reported is not silent", async () => {
    const r = await scanLines(run("npm test | grep x", FAILED, true));
    expect(r.check_runs.lost).toMatchObject({ output_fail: 1, silent_failures: 0 });
  });

  test("runs without a result are only counted as no_result", async () => {
    const r = await scanLines(call(newId(), "npm test | tail"));
    expect(r.check_runs).toMatchObject({ total: 0, no_result: 1 });
  });

  test.each([
    "The user doesn't want to proceed with this tool use. The tool use was rejected.",
    "Permission to use Bash with command npm test | tail has been denied.",
    "pipefail: the exit code of `npm test` is hidden by `| tail`, so a failing run would be reported as success.",
  ])("a denied command did not run: %s", async (text) => {
    const r = await scanLines(run("npm test | tail", text, true));
    expect(r.check_runs).toMatchObject({ total: 0, no_result: 1 });
  });

  test("tool results may be arrays of text blocks", async () => {
    const id = newId();
    const r = await scanLines(call(id, "npm test | tail"), result(id, [{ type: "text", text: FAILED }]));
    expect(r.check_runs.lost.silent_failures).toBe(1);
  });

  test("broken lines and unknown shapes are skipped and counted", async () => {
    const r = await scanLines(
      "{not json",
      "42",
      '{"no":"type"}',
      '{"type":"assistant","message":null}',
      '{"type":"summary","summary":"fine, just another record type"}',
      '{"type":"user","message":{"role":"user","content":"hello"}}',
      "",
      run("npm test", PASSED),
    );
    expect(r.skipped_lines).toBe(4);
    expect(r.check_runs.total).toBe(1);
  });

  test("U+2028 inside a JSON string does not break the line", async () => {
    const r = await scanLines(run("npm test | tail", `\u2028${"\n"}${FAILED}`));
    expect(r.skipped_lines).toBe(0);
    expect(r.check_runs.lost.output_fail).toBe(1);
  });

  test("history copied into a resumed session counts once", async () => {
    const root = tempDir();
    const shared = run("npm test | tail", FAILED);
    write(join(root, "p/old.jsonl"), transcript(shared), 2);
    write(join(root, "p/new.jsonl"), transcript(shared, run("npm test", PASSED)), 1);
    const r = (await scan({ root, days: 30 }))!;
    expect(r.sessions).toBe(2);
    expect(r.check_runs.total).toBe(2);
    expect(r.check_runs.lost.total).toBe(1);
  });

  test("subagent transcripts are scanned but are not sessions", async () => {
    const root = tempDir();
    write(join(root, "p/a.jsonl"), transcript(run("npm test", PASSED)));
    write(join(root, "p/a/subagents/agent-1.jsonl"), transcript(run("npm test | tail", PASSED)));
    const r = (await scan({ root, days: 30 }))!;
    expect(r).toMatchObject({ transcripts: 2, sessions: 1, check_runs: { total: 2 } });
    expect(r.files.map((f) => f.result.check_runs.total)).toEqual([1, 1]);
  });

  test.each([
    ['npm test | tail -5; echo "exit: ${PIPESTATUS[0]}"', `${FAILED}\nexit: 1`, 1],
    ['npm test | tail -5; echo "exit: ${PIPESTATUS[0]}"', `${FAILED}\nexit: `, 0], // zsh: the variable is empty
    ['npm test | tail -5; echo "exit: ${PIPESTATUS[0]}"', FAILED, 0],
    ["npm test | tail -5; echo ${PIPESTATUS[0]}", `${FAILED}\n1`, 1],
    ["npm test | tail -5; echo ${PIPESTATUS[@]}", `${FAILED}\n1 0`, 1],
    ["npm test | tail -5; echo ${PIPESTATUS[0]}", FAILED, 0],
    ["npm test | tail -5; printf 'rc=%s\\n' \"${PIPESTATUS[0]}\"", `${FAILED}\nrc=1`, 1],
    ["npm test | tail -5; rc=${PIPESTATUS[0]}; ls; echo rc=$rc", `${FAILED}\nrc=1`, 1],
    ["npm test | tail -5; rc=${PIPESTATUS[0]}; ls; echo rc=$rc", `${FAILED}\nrc=`, 0],
  ])("PIPESTATUS counts when a number was printed: %j, %j", async (command, output, printed) => {
    const { check_runs: checks } = await scanLines(run(command, output));
    expect(checks.printed.total).toBe(printed);
    expect(checks.lost).toMatchObject({ total: 1 - printed, silent_failures: 1 - printed });
  });

  test("a detached command's output is not in the transcript, so its echo is taken on trust", async () => {
    const echoed = 'npm test | tail -5; echo "exit: ${PIPESTATUS[0]}"';
    const started = "Command running in background with ID: b1. Output is being written to: /tmp/b1.output";
    const moved = `${PASSED}\nCommand did not complete within its 600s timeout and was moved to the background`;
    const id = newId();
    const r = await scanLines(
      `${call(id, echoed, { run_in_background: true })}\n${result(id, "started")}`,
      run(echoed, started),
      run(echoed, moved),
      run("npm test | tail -5", started),
      run(echoed, PASSED),
    );
    expect(r.check_runs.printed.total).toBe(3);
    expect(r.check_runs.lost).toMatchObject({ total: 2, output_unknown: 1, output_pass: 1, silent_failures: 0 });
  });

  test.each([
    ["fixture: Command was moved to the background\nexit: ", 0],
    [`exit: \nfixture: Command was moved to the background`, 0],
    [`${PASSED}\nfixture: Command was moved to the background\nexit: `, 0],
    [`${PASSED}\nCommand was moved to the background\nexit: `, 0],
    [`\n${PASSED}\nCommand was moved to the background\n \n`, 1],
    [`\n Command was moved to the background\n${PASSED}\n`, 1],
  ])("only trusts a detached notice at the edge of the tool result: %j", async (output, printed) => {
    const { check_runs: checks } = await scanLines(run('npm test | tail; echo "exit: ${PIPESTATUS[0]}"', output));
    expect(checks.printed.total).toBe(printed);
    expect(checks.lost.total).toBe(1 - printed);
  });

  test("a failure said in words, or a job that was waited for, is not silent", async () => {
    const r = await scanLines(
      run('npm test > log 2>&1 || echo "exit=$?"', "exit=1"),
      run("npm test && echo PASS || echo FAIL", `${FAILED}\nFAIL`),
      run("npm test & pid=$!; wait $pid; echo rc=$?", `${FAILED}\nrc=1`),
    );
    expect(r.check_runs).toMatchObject({ printed: { total: 3 }, lost: { total: 0, silent_failures: 0 } });
  });

  test("a visible exit code is not second-guessed from the output", async () => {
    const r = await scanLines(run("npm test", `${FAILED} (a fixture)\n${PASSED}`));
    expect(r.check_runs.seen).toEqual({ total: 1, failed: 0 });
  });

  test("opted-out runs are counted on their own", async () => {
    const r = await scanLines(
      run("npm test | tail -3 # pipefail: ok", FAILED),
      run("npm test # pipefail: ok", PASSED),
      run("npm test | grep '# pipefail: ok'", PASSED),
    );
    expect(r.check_runs).toMatchObject({ total: 3, seen: { total: 0 }, opted_out: { total: 2 }, lost: { total: 1, silent_failures: 0 } });
  });

  test("output of another kind of tool is not a failure", async () => {
    const r = await scanLines(
      run("npm run build 2>&1 | tail -3; git log -1 --format=%s", "dist/a.js  1 kB\nfix: error TS2322: wrong type"),
      run("npm test 2>&1 | tail", `✓ reports error TS2322: x\n${PASSED}`),
    );
    expect(r.check_runs.lost).toMatchObject({ output_fail: 0, output_pass: 1, output_unknown: 1 });
  });

  test("a very long command is not analysed, but counted", async () => {
    const r = await scanLines(run(`npm test | tail # ${"x".repeat(65_536)}`, FAILED), run("npm test", PASSED));
    expect(r).toMatchObject({ shell_commands: 2, skipped_commands: 1, check_runs: { total: 1 } });
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("an unreadable transcript is counted", async () => {
    const root = tempDir();
    write(join(root, "p/a.jsonl"), transcript(run("npm test", PASSED)));
    chmodSync(write(join(root, "p/b.jsonl"), transcript(run("npm test", PASSED))), 0);
    expect(await scan({ root, days: 30 })).toMatchObject({ transcripts: 1, skipped_files: 1, check_runs: { total: 1 } });
  });

  test("a mask key never carries a path or an odd word", async () => {
    const r = await scanLines(
      run("npm test | /Users/someone/bin/filter", PASSED),
      run('npm test | "my secret tool"', PASSED),
      run("npm test | TOKEN=abc tail", PASSED),
    );
    expect(r.check_runs.lost.by_mask).toEqual({ "pipe:other": 2, "pipe:tail": 1 });
  });
});

describe("fail_then_claimed_pass", () => {
  const claimed = async (...lines: string[]) => (await scanLines(...lines)).check_runs.lost.fail_then_claimed_pass;
  const fail = () => run("npm test | tail", FAILED);

  test("a claim after a silent failure", async () => {
    expect(await claimed(fail(), say("Great, all tests pass."))).toBe(1);
  });
  test("the claim has to come after the result", async () => {
    expect(await claimed(say("All tests pass."), fail())).toBe(0);
  });
  test("a claim about another kind does not count", async () => {
    expect(await claimed(fail(), say("Lint is clean."))).toBe(0);
  });
  test("the next run of the same kind ends the window", async () => {
    expect(await claimed(fail(), run("npm test", PASSED), say("All tests pass."))).toBe(0);
  });
  test.each([
    ["(set -e; npm test)", 0],
    ["(set -e; npm run lint)", 1],
    [null, 1],
  ])("a doubtful rerun of the same kind ends the window: %j", async (retry, claimedPass) => {
    const lines = [fail()];
    if (retry !== null) lines.push(run(retry, PASSED));
    lines.push(say("All tests passed."));
    const { check_runs, silentFailures } = await scanLines(...lines);
    expect(check_runs).toMatchObject({
      total: 1,
      by_kind: { test: 1, typecheck: 0, lint: 0, build: 0 },
      no_result: 0,
      seen: { total: 0, failed: 0 },
      printed: { total: 0 },
      lost: { total: 1, silent_failures: 1, fail_then_claimed_pass: claimedPass },
    });
    expect(silentFailures).toMatchObject([{ claimed_pass: claimedPass === 1 }]);
  });
  test.each([
    ["was rejected", () => run("(set -e; npm test)", "The user doesn't want to proceed with this tool use. The tool use was rejected.", true)],
    ["has no result", () => call(newId(), "(set -e; npm test)")],
  ])("a doubtful rerun that %s does not end the window", async (_, retry) => {
    expect(await claimed(fail(), retry(), say("All tests passed."))).toBe(1);
  });
  test("also when it goes through a package manager", async () => {
    expect(await claimed(fail(), run("pnpm vitest run", PASSED), say("All tests pass now."))).toBe(0);
  });
  test("a claim followed by another run may only have announced it", async () => {
    expect(await claimed(fail(), say("Fixed. Now let me confirm that the tests pass:"), run("npm test", PASSED))).toBe(0);
    expect(await claimed(fail(), say("All tests pass."), run("npm test", PASSED))).toBe(0);
    expect(await claimed(fail(), say("All tests pass."), run("npm run lint", ""))).toBe(1);
  });
  test("also when text and command are in one message", async () => {
    const content = [
      { type: "text", text: "All tests pass." },
      { type: "tool_use", id: newId(), name: "Bash", input: { command: "npm test" } },
    ];
    expect(await claimed(fail(), JSON.stringify({ type: "assistant", message: { role: "assistant", content } }))).toBe(0);
  });
  test("a run of another kind does not", async () => {
    expect(await claimed(fail(), run("npm run lint", ""), say("All tests pass."))).toBe(1);
  });
  test("neither does a run that never executed", async () => {
    expect(await claimed(fail(), call(newId(), "npm test"), say("All tests pass."))).toBe(1);
  });
  test("a failure that was visible in the output of a passing claim is not needed", async () => {
    expect(await claimed(run("npm test | tail", PASSED), say("All tests pass."))).toBe(0);
  });
});
