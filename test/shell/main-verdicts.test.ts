import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { analyzeCommand, type CheckRun } from "../../src/shell/analyze.js";
import { hasDoubtfulOptions } from "../../src/shell/doubt.js";
import { splitCommand } from "../../src/shell/split.js";
import { parseTree } from "../../src/shell/tree.js";

type FrozenRun = Omit<CheckRun, "statusEcho"> & { statusEcho?: { source: string; flags: string }[] };

const fixture: { commit: string; cases: [string, FrozenRun[]][] } = JSON.parse(
  readFileSync(new URL("../fixtures/main-verdicts.json", import.meta.url), "utf8"),
);
const cases = fixture.cases.map(([command, baseline]) => ({
  command,
  baseline,
  label: command.length > 160 ? `${command.slice(0, 64)}… (${command.length} characters)` : command,
}));

test.each(cases)(`${fixture.commit.slice(0, 7)} verdict or no runs: $label`, ({ command, baseline }) => {
  const expected = baseline.map(({ statusEcho, ...run }) => ({
    ...run,
    ...(statusEcho === undefined ? {} : { statusEcho: statusEcho.map(({ source, flags }) => new RegExp(source, flags)) }),
  }));
  const doubtful = hasDoubtfulOptions(parseTree(splitCommand(command)));
  expect(analyzeCommand(command)).toStrictEqual(doubtful ? [] : expected);
});
