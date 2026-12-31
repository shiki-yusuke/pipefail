import { describe, expect, test } from "vitest";
import { judgeRuns, parseCheckOutput } from "../src/output/parse.js";
import { type CheckKind, analyzeCommand } from "../src/shell/analyze.js";

type Row = [tool: string, text: string, verdict: string, summary?: string];

const table: Record<string, [CheckKind, Row[]]> = {
  vitest: ["test", [
    ["vitest", " Test Files  1 failed | 15 passed (16)\n      Tests  3 failed | 217 passed (220)", "fail", "vitest: 3 failed, 217 passed"],
    ["npm test", "      Tests  220 passed (220)", "pass", "vitest: 220 passed"],
    ["npm test", " Test Files  1 failed | 15 passed (16)", "fail", "vitest: 1 failed, 15 passed (files)"],
    ["npm test", " Test Files  1 failed | 1 passed (2)\n      Tests  4 passed (4)", "fail"],
    ["npm test", " Test Files  2 passed (2)\n      Tests  4 passed (4)\n     Errors  1 error", "fail", "vitest: 1 unhandled error"],
    ["vitest", "\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[31m3 failed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[32m2 passed\u001b[39m (5)", "fail"],
    ["vitest", "      Tests  5 skipped (5)", "unknown"],
    ["vitest", " ✓ test/a.test.ts (3 tests) 2ms", "unknown"],
  ]],
  jest: ["test", [
    ["jest", "Tests:       1 failed, 5 passed, 6 total", "fail", "jest: 1 failed, 5 passed"],
    ["npm test", "Test Suites: 2 passed, 2 total\nTests:       6 passed, 6 total", "pass", "jest: 6 passed"],
    ["npm test", "Test Suites: 1 failed, 1 passed, 2 total\nTests:       6 passed, 6 total", "fail"],
    ["jest", "Tests:       0 total", "unknown"],
  ]],
  pytest: ["test", [
    ["pytest", "== 1 failed, 4 passed in 0.5s ==", "fail", "pytest: 1 failed, 4 passed"],
    ["pytest", "5 passed in 0.12s", "pass", "pytest: 5 passed"],
    ["pytest", "===== 5 passed, 2 warnings in 65.20s (0:01:05) =====", "pass"],
    ["pytest", "2 errors in 0.3s", "fail", "pytest: 2 errors"],
    ["pytest", "FAILED tests/test_a.py::test_x - assert 1 == 2", "fail"],
    ["pytest", "== no tests ran in 0.01s ==", "unknown"],
    ["pytest", "== 3 skipped in 0.01s ==", "unknown"],
    ["pytest", ".....", "unknown"],
  ]],
  unittest: ["test", [
    ["unittest", "Ran 381 tests in 8.2s\n\nOK", "pass", "unittest: 381 tests OK"],
    ["unittest", "Ran 381 tests in 8.2s\n\nOK (skipped=1)", "pass"],
    ["unittest", "Ran 381 tests in 8.2s\n\nFAILED (failures=1, errors=2)", "fail", "unittest: failures=1, errors=2"],
    ["unittest", "OK", "unknown"],
    ["unittest", "Ran 0 tests in 0.0s\n\nOK", "unknown"],
    ["unittest", "Ran 381 tests in 8.2s", "unknown"],
  ]],
  "go test": ["test", [
    ["go test", "ok  \tpkg/a\t0.3s\nok  \tpkg/b\t(cached)", "pass", "go test: 2 packages ok"],
    ["go test", "ok  \tpkg/a\t0.3s\nFAIL\tpkg/b\t0.2s\nFAIL", "fail"],
    ["go test", "--- FAIL: TestX (0.00s)", "fail", "go test: 1 test failed"],
    ["go test", "FAIL\tpkg/b [build failed]", "fail"],
    ["go test", "FAIL", "fail"],
    ["go test", "PASS", "pass"],
    ["npm test", "PASS", "unknown"],
    ["go test", "?   \tpkg/a\t[no test files]", "unknown"],
  ]],
  "cargo test": ["test", [
    ["cargo test", "test result: ok. 5 passed; 0 failed; 0 ignored", "pass", "cargo test: 5 passed"],
    ["cargo test", "test result: ok. 5 passed; 0 failed; 0 ignored\ntest result: FAILED. 4 passed; 1 failed; 0 ignored", "fail"],
    ["cargo test", "error[E0599]: no method named `x`", "fail"],
    ["cargo test", "test result: ok. 0 passed; 0 failed; 0 ignored", "unknown"],
    ["cargo test", "running 5 tests", "unknown"],
  ]],
  "node:test": ["test", [
    ["node --test", "# tests 5\n# pass 5\n# fail 0", "pass", "node:test: 5 passed"],
    ["node --test", "ℹ pass 5\nℹ fail 1", "fail", "node:test: 1 failed, 5 passed"],
    ["npm test", "# pass 5\n# fail 0\n# cancelled 1", "fail"],
    ["node --test", "# pass 5", "unknown"],
  ]],
  mocha: ["test", [
    ["mocha", "  5 passing (12ms)", "pass", "mocha: 5 passed"],
    ["mocha", "  5 passing (12ms)\n  1 failing", "fail", "mocha: 1 failed, 5 passed"],
    ["mocha", "  ✔ works", "unknown"],
  ]],
  rspec: ["test", [
    ["rspec", "5 examples, 0 failures", "pass", "rspec: 5 passed"],
    ["rspec", "5 examples, 2 failures", "fail", "rspec: 2 failed, 3 passed"],
    ["rspec", "0 examples, 0 failures, 1 error occurred outside of examples", "fail"],
    ["rspec", "0 examples, 0 failures", "unknown"],
  ]],
  tsc: ["typecheck", [
    ["tsc", "src/a.ts(1,2): error TS2304: Cannot find name 'x'.", "fail", "tsc: 1 error"],
    ["npm typecheck", "Found 3 errors in 2 files.", "fail", "npm typecheck: 3 errors"],
    ["tsc", "Found 0 errors. Watching for file changes.", "unknown"],
    ["tsc", "", "unknown"],
    ["tsc", "error TS5023: Unknown compiler option 'x'.", "fail"],
    ["tsc", "\u001b[31merror TS5023: Unknown compiler option 'x'.", "fail"],
    ["tsc", "Found 1 error in src/a.ts:3", "fail"],
    ["tsc", "Found 2 errors.", "fail"],
    ["tsc", "Found 2 errors in the docs", "unknown"],
    ["tsc", "fix: error TS2322: wrong type", "unknown"],
  ]],
  eslint: ["lint", [
    ["eslint", "✖ 3 problems (2 errors, 1 warning)", "fail", "eslint: 2 errors, 1 warning"],
    ["npm lint", "✖ 2 problems (0 errors, 2 warnings)", "pass", "eslint: 0 errors, 2 warnings"],
    ["prettier", "✖ 1 problem (0 errors, 1 warning)", "pass", "prettier: 0 errors, 1 warning"],
    ["npm lint", "3 errors, 1 warning", "unknown"],
    ["eslint", "✖ 2 problems (0 errors, 2 warnings)\n\nESLint found too many warnings (maximum: 0).", "fail"],
    ["eslint", "", "unknown"],
  ]],
  ruff: ["lint", [
    ["ruff", "Found 3 errors.", "fail", "ruff: 3 errors"],
    ["ruff", "Found 3 errors (3 fixed, 0 remaining).", "pass"],
    ["ruff", "Found 3 errors (2 fixed, 1 remaining).", "fail"],
    ["ruff", "All checks passed!", "pass"],
    ["ruff", "warning: something", "unknown"],
  ]],
  mypy: ["typecheck", [
    ["mypy", "Success: no issues found in 12 source files", "pass"],
    ["mypy", "Found 2 errors in 1 file (checked 12 source files)", "fail", "mypy: 2 errors"],
    ["mypy", "a.py:1: note: hi", "unknown"],
  ]],
  pyright: ["typecheck", [
    ["pyright", "0 errors, 0 warnings, 0 informations", "pass", "pyright: 0 errors"],
    ["pyright", "3 errors, 0 warnings, 0 informations", "fail", "pyright: 3 errors"],
    ["npm typecheck", "3 errors, 1 warning", "fail"],
    ["npm typecheck", "there were 3 errors, 1 warning", "unknown"],
    ["pyright", "No configuration file found.", "unknown"],
  ]],
  biome: ["lint", [
    ["biome", "Found 3 errors.", "fail", "biome: 3 errors"],
    ["biome", "Checked 12 files in 5ms. No fixes applied.", "unknown"],
  ]],
  rustc: ["build", [
    ["cargo build", "error: could not compile `x` (lib) due to 1 previous error", "fail"],
    ["cargo build", "error[E0599]: no method", "fail"],
    ["npm build", "dist/a.js  1 kB\nfix: error TS2322: wrong type", "unknown"],
    ["npm build", "src/a.ts(3,5): error TS2322: wrong type", "fail"],
    ["cargo build", "    Finished `dev` profile", "unknown"],
  ]],
  "across formats": ["test", [
    ["npm test", "      Tests  5 passed (5)\n== 1 failed, 4 passed in 0.5s ==", "fail"],
    ["npm test", "✓ reports error TS2322: x\n Test Files  1 passed (1)\n      Tests  5 passed (5)", "pass", "vitest: 5 passed"],
    ["npm test", "✓ reports src/a.ts(3,5): error TS2322: x\n      Tests  5 passed (5)", "pass"],
    ["npm test", "Found 3 errors in fixture\n      Tests  5 passed (5)", "pass"],
    ["npm test", "Found 3 errors in fixture", "unknown"],
    ["npm test", "Found 3 errors.\n      Tests  5 passed (5)", "pass"],
    ["npm test", "3 errors, 1 warning", "unknown"],
    ["npm test", "src/a.ts(3,5): error TS2322: x", "fail", "npm test: 1 error"],
    ["npm test", "All checks passed!", "unknown"],
    ["vitest", "== 1 failed, 4 passed in 0.5s ==", "unknown"],
    ["npm test", "0 failed, 0 errors", "unknown"],
    ["npm test", "The docs say 3 tests failed last week", "unknown"],
    ["npm test", "", "unknown"],
  ]],
};

describe.each(Object.entries(table))("parseCheckOutput: %s", (_name, [kind, rows]) => {
  test.each(rows)("%s %j -> %s", (tool, text, verdict, summary) => {
    const result = parseCheckOutput(kind, tool, text);
    expect(result.verdict).toBe(verdict);
    if (summary !== undefined) expect(result.summary).toBe(summary);
    if (verdict === "unknown") expect(result.summary).toBeUndefined();
  });
});

describe("judgeRuns", () => {
  const verdicts = (command: string, text: string) => judgeRuns(analyzeCommand(command), text).map((v) => v.verdict);
  test.each<[string, string, string, string[]]>([
    ["echoed zero", "npm run build; echo \"exit=$?\"", "exit=0", ["pass"]],
    ["echoed non-zero", "npm run build; echo \"exit code: $?\"", "Exit code: 2", ["fail"]],
    ["one echo per run, in order", 'npm run build; echo "EXIT=$?"; npm test; echo "EXIT=$?"', "EXIT=0\nEXIT=1", ["pass", "fail"]],
    ["fewer echoes than runs", 'npm run build; npm test; echo "exit=$?"', "exit=0", ["unknown", "unknown"]],
    ["the status of tail says nothing", 'npm test | tail -1; echo "exit=$?"', "exit=0", ["unknown"]],
    ["the status of grep says nothing", 'npm test | grep FAIL; echo "exit=$?"', "exit=1", ["unknown"]],
    ["PIPESTATUS does", 'npm test | tail -1; echo "exit=${PIPESTATUS[0]}"', "exit=1", ["fail"]],
    ["a failing summary beats an echoed zero", 'npm test; echo "exit=$?"', "Tests:  1 failed, 1 total\nexit=0", ["fail"]],
    ["each kind reads its own formats", "npm run lint | tail; npm test | tail", "✖ 1 problem (1 error, 0 warnings)\n5 passed in 0.1s", ["fail", "pass"]],
    ["a run whose exit code was seen is not judged", "npm test", "      Tests  1 failed (1)", ["unknown"]],
    ["nor does it take the blame", "npx vitest run a && npx vitest run b | tail", "      Tests  1 failed (1)", ["unknown", "fail"]],
    ["pyright by the command", "scripts/lint.sh pyright | tail", "3 errors, 1 warning", ["fail"]],
    ["one failure is charged once", "npx vitest run a | tail; npx vitest run b | tail", "      Tests  1 failed (1)", ["fail", "unknown"]],
  ])("%s", (_name, command, text, expected) => {
    expect(verdicts(command, text)).toEqual(expected);
  });
});

test("a long run of blank lines is handled quickly", () => {
  const started = performance.now();
  expect(parseCheckOutput("test", "npm test", "\n".repeat(30_000)).verdict).toBe("unknown");
  expect(performance.now() - started).toBeLessThan(2000);
});
