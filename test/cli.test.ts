import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { maskLine } from "../src/render/terminal.js";
import { oneLine, percent } from "../src/render/format.js";
import { cli, run, say, tempDir, transcript, write } from "./helpers.js";

const FAILED = "      Tests  1 failed | 4 passed (5)";

function project(): string {
  const root = tempDir();
  const secret = `SECRET=hunter2 npm test 2>&1 | tail -5 # ${"x".repeat(200)}`;
  write(join(root, "proj/a.jsonl"), transcript(run(secret, FAILED), say("All tests pass."), run("npm run lint", "")));
  return root;
}

describe("demo", () => {
  test("prints the whole report", async () => {
    const { code, out } = await cli(["demo"]);
    expect(code).toBe(0);
    expect(out).toBe(`pipefail 0.1.0 — did your agent actually see the exit code?

  3 sessions · all time · 17 shell commands · 15 check runs
  (test 7 · typecheck 3 · lint 4 · build 1)

  exit code seen        4   27%  ██████░░░░░░░░░░░░░░░░░░
  exit code printed     1    7%  ██░░░░░░░░░░░░░░░░░░░░░░   (echo $? — visible only as text)
  exit code lost       10   67%  ████████████████░░░░░░░░
      | tail 5 · | head 2 · ; then more commands 1 · | grep 1 · other 1

  What the output said when the exit code was lost
      passed                                  4
      no recognised result in the output      3
      failed, but the command exited 0        3
        … and after 1 of these the agent said the checks passed

  Stop it:   npx pipefail hook install
  Share it:  npx pipefail --card pipefail.svg
  Everything ran locally. Nothing left this machine.
`);
  });

  test("the README shows the real demo output", async () => {
    const { out } = await cli(["demo"]);
    expect(readFileSync(join(import.meta.dirname, "../README.md"), "utf8")).toContain(out.trimEnd());
  });
});

describe("scan", () => {
  test("a missing root is a hint, not a failure", async () => {
    const { code, out } = await cli([]);
    expect(code).toBe(0);
    expect(out).toMatch(/^No Claude Code transcripts at .*\n$/);
    const json = await cli(["--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ schema: "pipefail.scan/v1", sessions: 0 });
  });

  test("an empty window says so", async () => {
    const { code, out } = await cli(["scan", "--dir", tempDir()]);
    expect(code).toBe(0);
    expect(out).toContain("0 sessions · last 30 days · 0 shell commands · 0 check runs");
    expect(out).toContain("No test, lint, typecheck or build runs found in this window.");
  });

  test("counts only checks whose commands can be analysed", async () => {
    const dir = tempDir();
    write(join(dir, "sample.jsonl"), transcript(
      run("(set -o pipefail); npm test | tail", FAILED),
      run("set +o pipefail; npm test | tail", FAILED),
    ));
    const { code, out } = await cli(["scan", "--dir", dir, "--all", "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ shell_commands: 2, check_runs: { total: 1, lost: { total: 1 } } });
  });

  test("command text appears only with --details", async () => {
    const dir = project();
    const plain = await cli(["--dir", dir]);
    expect(plain.out).not.toContain("hunter2");
    const detailed = await cli(["--dir", dir, "--details", "1"]);
    expect(detailed.out).toContain("2026-12-30  app  SECRET=hunter2 npm test 2>&1 | tail -5");
    expect(detailed.out).toContain("vitest: 1 failed, 4 passed · claimed pass");
    expect(detailed.out).not.toContain("x".repeat(120));
  });

  test("--json is one object without commands, paths or timestamps", async () => {
    const dir = project();
    const { out } = await cli(["--dir", dir, "--days=7", "--json"]);
    const report = JSON.parse(out);
    expect(Object.keys(report)).toEqual([
      "schema", "version", "window", "transcripts", "sessions", "skipped_files", "skipped_lines", "shell_commands",
      "skipped_commands", "check_runs",
    ]);
    expect(report.window).toEqual({ days: 7, all: false });
    expect(report.check_runs.lost).toMatchObject({ total: 1, silent_failures: 1, fail_then_claimed_pass: 1 });
    expect(out).not.toMatch(/hunter2|2026-|\/work|pipefail-test/);
    const detailed = JSON.parse((await cli(["--dir", dir, "--json", "--details"])).out);
    expect(detailed.details).toHaveLength(1);
    expect(detailed.details[0]).toMatchObject({ project: "app", kind: "test", claimed_pass: true });
  });

  test("colour only on a terminal, without NO_COLOR and --no-color", async () => {
    const colored = async (argv: string[], options: object) => (await cli(["demo", ...argv], options)).out.includes("\u001b[");
    expect(await colored([], { isTty: true })).toBe(true);
    expect(await colored([], { isTty: false })).toBe(false);
    expect(await colored([], { isTty: true, env: { NO_COLOR: "1" } })).toBe(false);
    expect(await colored(["--no-color"], { isTty: true })).toBe(false);
  });

  test("--card writes a self-contained image with aggregates only", async () => {
    const cwd = tempDir();
    const { out } = await cli(["--dir", project(), "--card", "card.svg"], { cwd });
    expect(out).toContain(`Card written to ${join(cwd, "card.svg")}`);
    const svg = readFileSync(join(cwd, "card.svg"), "utf8");
    expect(svg).toContain('width="1200" height="630"');
    expect(svg).toContain(">50%</text>");
    expect(svg).toContain("of my coding agent&#39;s test, lint and build runs lost their exit code");
    expect(svg).toContain("github.com/shiki-yusuke/pipefail");
    expect(svg).toContain(">failed, but the command exited 0</text>");
    expect(svg).not.toMatch(/<script|<image|href|url\(|hunter2|proj/);
  });

  test("--card replaces its own files only, unless forced", async () => {
    const cwd = tempDir();
    const path = join(cwd, "card.svg");
    const card = (...more: string[]) => cli(["--dir", project(), "--card", "card.svg", ...more], { cwd });
    for (const text of ["precious", "", '<svg xmlns="x"><title>mine</title></svg>']) {
      writeFileSync(path, text);
      const { code, out, err } = await card();
      expect([code, out]).toEqual([1, ""]);
      expect(err).toContain("is not a pipefail card");
      expect(readFileSync(path, "utf8")).toBe(text);
    }
    expect((await card("--force")).code).toBe(0);
    expect(readFileSync(path, "utf8")).toMatch(/^<svg/);
    expect((await card()).code).toBe(0);
    expect((await cli(["demo", "--card", "."], { cwd })).code).toBe(1);
  });

  test("names of unknown commands stay out of the report and the JSON", async () => {
    const root = tempDir();
    const commands = ["npm test | acme-payroll-filter", "npm test; deploy-to-acme-prod.sh", "npm test || acme-notify", "npm test | tail"];
    write(join(root, "proj/a.jsonl"), transcript(...commands.map((c) => run(c, ""))));
    const text = (await cli(["--dir", root])).out;
    expect(text).toContain("; then more commands 1 · | tail 1 · || fallback 1 · other 1");
    const json = (await cli(["--dir", root, "--json"])).out;
    expect(JSON.parse(json).check_runs.lost.by_mask).toEqual({ "or:other": 1, "pipe:other": 1, "pipe:tail": 1, "sequence:other": 1 });
    expect(text + json).not.toContain("acme");
  });

  test("opted-out runs and skipped input get a line only when there are any", async () => {
    const root = tempDir();
    write(join(root, "p/a.jsonl"), transcript(run("npm test | tail # pipefail: ok", ""), run(`: ${"x".repeat(65_536)}`, "")));
    const { out } = await cli(["--dir", root]);
    expect(out).toContain("  opted out             1  100%");
    expect(out).toContain("  1 shell command too long to analyse");
    expect((await cli(["demo"])).out).not.toMatch(/opted out|too long|could not be read/);
  });

  test.each([
    [["--nope"]],
    [["frobnicate"]],
    [["--days"]],
    [["--days", "0"]],
    [["--days", "7", "--all"]],
    [["check"]],
    [["hook"]],
    [["hook", "install", "--mode", "loud"]],
    [["hook", "install", "--global", "--local"]],
    [["demo", "--dir", "x"]],
  ])("usage error: %j", async (argv) => {
    const { code, out, err } = await cli(argv);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toMatch(/^pipefail: .+/);
  });

  test("--help and --version", async () => {
    expect((await cli(["--help"])).out).toContain("pipefail hook install");
    expect(await cli(["--version"])).toEqual({ code: 0, out: "0.1.0\n", err: "" });
  });
});

describe("check", () => {
  test("reports no runs when options are doubtful", async () => {
    expect(await cli(["check", "(set -o pipefail); npm test | tail"])).toEqual({
      code: 0,
      out: "No test, lint, typecheck or build run found in this command.\n",
      err: "",
    });
  });
  test("lost with a rewrite", async () => {
    const { code, out } = await cli(["check", "npm test 2>&1 | tail -5"]);
    expect(code).toBe(1);
    expect(out).toContain("`npm test 2>&1` (test): exit code LOST, hidden by `| tail`");
    expect(out).toContain("\nset -o pipefail; npm test 2>&1 | tail -5\n");
  });
  test("lost without a rewrite", async () => {
    const { code, out } = await cli(["check", "npm test || true"]);
    expect(code).toBe(1);
    expect(out).toContain("Drop the `||` fallback");
  });
  test.each([
    'tsc --noEmit 2>&1 | grep -c "error TS"',
    "npm test | head -5",
    "npm test | tail; echo $?",
  ])("its own suggestion passes: %s", async (command) => {
    const { out } = await cli(["check", command]);
    const fix = out.split("Run this instead:\n")[1]!.trimEnd();
    expect((await cli(["check", fix])).code).toBe(0);
  });
  test.each([
    "npm test",
    "ls | tail",
    "npm test; echo $?",
    'npm test 2>&1 | tail -5; echo "exit=${PIPESTATUS[0]}"',
    "npm test && echo PASS || echo FAIL",
    "npm test & wait $!",
    "npm test | tail # pipefail: ok",
  ])("exit 0: %s", async (command) => {
    expect((await cli(["check", command])).code).toBe(0);
  });
});

describe("formatting", () => {
  test("percent", () => {
    expect([percent(0, 10), percent(1, 1000), percent(468, 552), percent(5, 5), percent(0, 0)]).toEqual([
      "0%", "<1%", "85%", "100%", "0%",
    ]);
  });
  test("mask line merges and keeps the four largest groups", () => {
    const line = maskLine({
      "pipe:tail": 1269, "pipe:grep": 122, "sequence:echo": 40, "sequence:git": 25, "or:true": 9, "or:echo": 1,
      "pipe:head": 6, "background:&": 5,
    });
    expect(line).toBe("| tail 1,269 · | grep 122 · ; then more commands 65 · || fallback 10 · other 11");
  });
  test("oneLine drops control characters", () => {
    expect(oneLine("a\n\u001b[31mb\tc", 50)).toBe("a [31mb c");
    expect(oneLine("abcdef", 4)).toBe("abc…");
  });
});
