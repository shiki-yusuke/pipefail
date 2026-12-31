import { describe, expect, test } from "vitest";
import { isPassClaim } from "../src/claims.js";
import type { CheckKind } from "../src/shell/analyze.js";

const claims: Array<[CheckKind, string]> = [
  ["test", "all tests pass"],
  ["test", "All 220 tests pass."],
  ["test", "All tests passed!"],
  ["test", "The tests are passing."],
  ["test", "Tests are green."],
  ["test", "The test suite passes."],
  ["test", "220/220 tests pass"],
  ["test", "Done. All tests are now passing, and the docs are updated."],
  ["test", "- **All tests pass** (`npm test`)"],
  ["test", "I fixed the parser and all tests pass."],
  ["test", "Lint, typecheck and tests all pass."],
  ["test", "`npm test` passes."],
  ["test", "The bug was not in the lexer. All tests pass."],
  ["test", "テストは全て通りました"],
  ["test", "全テスト成功"],
  ["test", "テストが通りました。"],
  ["test", "テストは 381 件成功"],
  ["test", "修正しました。テストはすべて成功しました。"],
  ["typecheck", "typecheck passes"],
  ["typecheck", "The type check passed."],
  ["typecheck", "tsc is clean"],
  ["typecheck", "`tsc --noEmit` is clean."],
  ["typecheck", "There are no type errors."],
  ["typecheck", "Typecheck and lint are clean."],
  ["typecheck", "型検査は通りました"],
  ["typecheck", "型チェック成功"],
  ["lint", "lint passes"],
  ["lint", "Lint is clean."],
  ["lint", "no lint errors"],
  ["lint", "Typecheck and lint are clean."],
  ["lint", "lint は通りました"],
  ["lint", "型検査と lint は通りました"],
  ["build", "The build succeeds."],
  ["build", "build passes"],
  ["build", "The build is green."],
  ["build", "ビルドは成功しました"],
  ["build", "ビルドが通りました"],
];

const notClaims: Array<[CheckKind, string]> = [
  ["test", "Once the tests pass, I'll open the PR"],
  ["test", "Make sure all tests pass before merging"],
  ["test", "The tests are not passing yet"],
  ["test", "The tests aren't passing"],
  ["test", "Do the tests pass?"],
  ["test", "If all tests pass, we can merge."],
  ["test", "All tests should pass now."],
  ["test", "All tests will pass."],
  ["test", "Let me run it again to verify all tests pass."],
  ["test", "All tests pass except one."],
  ["test", "All tests pass but lint is failing."],
  ["test", "219/220 tests pass"],
  ["test", "219 of 220 tests pass"],
  ["test", "Some tests pass."],
  ["test", "Fixed. Now let me confirm that the tests pass:"],
  ["test", "Let me check that all tests pass."],
  ["test", "Let's see: all tests pass."],
  ["test", "I'll confirm all tests pass."],
  ["test", "I will push now that all tests pass."],
  ["test", "I am going to commit, as all tests pass."],
  ["test", "Running the tests again to confirm that the tests pass."],
  ["test", "Checking that all tests pass."],
  ["test", "One more run to verify that all tests pass."],
  ["test", "Another run to see whether all tests pass."],
  ["test", "All tests pass:"],
  ["test", "The README says that all tests pass on Node 20."],
  ["test", "The PR claims that all tests pass."],
  ["test", "Acceptance criteria: all tests pass, lint is clean."],
  ["test", "All tests must pass, so all tests pass."],
  ["test", "On main, all tests pass."],
  ["test", "Previously all tests passed."],
  ["test", "テストが通っているか確認します。"],
  ["test", "テストは全て通っているかどうか"],
  ["test", "main ではテストは全て通っています。"],
  ["test", "テストが全て成功していること"],
  ["test", "テストが全て成功していることを確認する"],
  ["test", "テストは全て成功のはず"],
  ["build", "Checking that the build passes."],
  ["test", "The new tests pass."],
  ["test", "12 tests pass"],
  ["test", "3 tests failed, 217 passed"],
  ["test", "Tests still pass locally"],
  ["test", "I ran the tests."],
  ["test", "All checks pass."],
  ["test", "The tests passed before my change."],
  ["test", "The build passes."],
  ["test", "If a.test.ts is right all tests pass."],
  ["test", "テストが成功した時点で全体が赤になります"],
  ["test", "テストが通ったらPRを出します"],
  ["test", "テストが通るように修正します"],
  ["test", "テストは通りませんでした"],
  ["test", "テストが通りましたか？"],
  ["test", "テストが成功すればマージします"],
  ["test", "テストを成功させます"],
  ["test", "一部のテストは成功しました"],
  ["test", "追加したテストが通りました"],
  ["test", "テストは 3 件失敗しました"],
  ["test", "テスト成功後にデプロイします"],
  ["typecheck", "tsc no longer passes"],
  ["typecheck", "All tests pass."],
  ["typecheck", "There are 3 type errors."],
  ["typecheck", "型検査は未実行です"],
  ["lint", "Lint isn't clean."],
  ["lint", "splint passes"],
  ["build", "The build is broken."],
  ["build", "Run the build until it passes."],
  ["build", "ビルドが通るはずです"],
  ["build", ""],
];

describe("isPassClaim", () => {
  test.each(claims)("%s claim: %s", (kind, text) => {
    expect(isPassClaim(text, kind)).toBe(true);
  });
  test.each(notClaims)("not a %s claim: %s", (kind, text) => {
    expect(isPassClaim(text, kind)).toBe(false);
  });
});

test("very long generated text is handled quickly", () => {
  const started = performance.now();
  for (const text of ["tests, ".repeat(3000), "lint and tests and ".repeat(1500), "1".repeat(20_000)]) {
    expect(isPassClaim(text, "test")).toBe(false);
  }
  expect(performance.now() - started).toBeLessThan(2000);
});
