import { readFileSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Extract this commit with git archive into .tmp-codex/main-src and build it
// there before running this script. Only the archived analyzer produces verdicts.
const commit = "02b5d383cae89479b99fcaf9240027a2d43e9de6";
const archive = new URL("../../.tmp-codex/main-src/", import.meta.url);
const { analyzeCommand } = await import(new URL("dist/shell/analyze.js", archive));

const source = readFileSync(new URL("test/shell/analyze.test.ts", archive), "utf8");
const table = /^const table: [^\n]+ = (\{\n[\s\S]*?^\});$/m.exec(source)?.[1];
if (table === undefined) throw new Error("Could not find the archived analyzer test table");
const analyzerTable = Object.values(runInNewContext(`(${table})`)).flatMap((rows) => rows.map(([command]) => command));

// All string inputs to pre() in the archived hook tests, including the
// generated rewrite, both padded lengths, and the Read event's command.
const preToolUse = [
  "npx vitest run | tail -3",
  "set -o pipefail; npx vitest run | tail -3",
  "npx vitest run | tail -3 # pipefail: ok",
  "npm test | head -5; git status",
  "npm test || true",
  "npm test; git status",
  "npm test &",
  "npm test | head -5",
  'L=$(mktemp); npm test > "$L" 2>&1; rc=$?; head -5 < "$L"; (exit $rc)',
  "npm test | tail -3 ".padEnd(16_384, "x"),
  "npm test | tail -3 ".padEnd(16_385, "x"),
  "npm test",
  "npm test; echo $?",
  "ls | tail",
  "",
  'npm test 2>&1 | tail -5; echo "exit=${PIPESTATUS[0]}"',
  "npm test || echo failed",
  "npm test & pid=$!; wait $pid",
  "npm test | tail",
];

const settings = [
  "set -o pipefail", "set +o pipefail", "set -e", "set +e", "set -eo pipefail", "set -euo pipefail",
  "setopt pipefail", "unsetopt pipefail", "setopt nopipefail", "shopt -so pipefail", "emulate sh",
  'eval "set -o pipefail"', "command set -o pipefail", "set -o pipefail 2>/dev/null", 'set -"$X"',
];
const placements = [
  (setting, check) => `${setting}; ${check}`,
  (setting, check) => `cd . && ${setting} && ${check}`,
  (setting, check) => `cd . && ${setting}; ${check}`,
  (setting, check) => `cd . || ${setting}; ${check}`,
  (setting, check) => `${setting} || true; ${check}`,
  (setting, check) => `${setting} | cat; ${check}`,
  (setting, check) => `${setting} & ${check}`,
  (setting, check) => `(${setting}); ${check}`,
  (setting, check) => `(${setting}; ${check})`,
  (setting, check) => `(${setting}; ${check.split(" | ")[0]}) | tail`,
  (setting, check) => `{ ${setting}; }; ${check}`,
  (setting, check) => `if cd .; then ${setting}; fi; ${check}`,
  (setting, check) => `if ${setting}; then ${check}; fi`,
  (setting, check) => `for x in 1; do ${setting}; done; ${check}`,
  (setting, check) => `while false; do ${setting}; done; ${check}`,
  (setting, check) => `f() { ${setting}; }; ${check}`,
  (setting, check) => `f() { ${setting}; }; f; ${check}`,
];
const checks = [
  "npm test | tail", "npm test; echo done", "npm test || true", "npm test", "npm test | tail; echo ${PIPESTATUS[0]}",
];
const grid = settings.flatMap((setting) => placements.flatMap((place) => checks.map((check) => place(setting, check))));

const encode = (value) => JSON.stringify(value, (_key, item) =>
  item instanceof RegExp ? { source: item.source, flags: item.flags } : item);
const commands = new Set([...analyzerTable, ...preToolUse, ...grid]);
const verdicts = [...commands].map((command) => encode([command, analyzeCommand(command)]));
writeFileSync(new URL("main-verdicts.json", import.meta.url),
  `{
  "commit": ${encode(commit)},
  "cases": [
    ${verdicts.join(",\n    ")}
  ]
}
`);
