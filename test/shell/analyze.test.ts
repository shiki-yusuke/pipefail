import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { analyzeCommand, isLost } from "../../src/shell/analyze.js";
import { suggestFix } from "../../src/shell/fix.js";
import { Option, pipelineOptions } from "../../src/shell/options.js";
import { splitCommand } from "../../src/shell/split.js";
import { parseTree } from "../../src/shell/tree.js";
import { tempDir, write } from "../helpers.js";

/** `npm test=pipe:tail`, `tsc=seen`, `pytest=sequence:echo+printed` */
function summary(command: string): string[] {
  return analyzeCommand(command).map((r) => {
    const mask = r.mask ? `${r.mask.type}:${r.mask.by}` : "seen";
    return `${r.tool}=${mask}${r.mask && r.exitPrinted ? "+printed" : ""}${r.optedOut ? "+opted-out" : ""}`;
  });
}

const pipefailInBash: Array<[string, string[]]> = [
  ["set -o pipefail; set +oe pipefail; npm test | tail", ["npm test=pipe:tail"]],
  ["set -ox pipefail; npm test | tail", ["npm test=seen"]],
  ["set -eo pipefail; npm test | tail", ["npm test=seen"]],
  ["set -oe pipefail; npm test | tail", ["npm test=seen"]],
  ["set -o errexit -o pipefail; npm test | tail", ["npm test=seen"]],
  ["set -o pipefail -o errexit; npm test | tail", ["npm test=seen"]],
  ["set -oo pipefail errexit; npm test | tail", ["npm test=seen"]],
  ["set -o pipefail; set +oo errexit pipefail; npm test | tail", ["npm test=pipe:tail"]],
  ["set -o pipefail; set + +o pipefail; npm test | tail", ["npm test=pipe:tail"]],
  ["set -o pipefail; set +o errexit; npm test | tail", ["npm test=seen"]],
  ["set -o pipefail; set -o; npm test | tail", ["npm test=seen"]],
  ["set -o pipefail; off() { set +o pipefail; }; cd . && off; npm test | tail", ["npm test=pipe:tail"]],
  ["on() { set -o pipefail; }; on; npm test | tail", ["npm test=seen"]],
  ["on() { set -o pipefail; }; npm test | tail", ["npm test=pipe:tail"]],
  ["if set -o pipefail; then npm test | tail; fi", ["npm test=seen"]],
  ["if false; then :; elif set -o pipefail; then npm test | tail; fi", ["npm test=seen"]],
  ["set -o pipefail 2>/dev/null && npm test | tail", ["npm test=seen"]],
  ["set -o pipefail; if true; then (set +o pipefail); fi; npm test | tail", ["npm test=seen"]],
  ["set -o pipefail; if true; then set +o pipefail; fi; npm test | tail", ["npm test=pipe:tail"]],
  ["set -o pipefail; $(npm test >/dev/null) | cat", ["npm test=seen"]],
  ["shopt -so pipefail; npm test | tail", ["npm test=seen"]],
  ["set -o pipefail; shopt -u -o pipefail; npm test | tail", ["npm test=pipe:tail"]],
  ["set -o pipefail; shopt -s nullglob; npm test | tail", ["npm test=seen"]],
  ["on() { return 0; set -o pipefail; }; on; npm test | tail", ["npm test=pipe:tail"]],
  ["set -o pipefail; if cd .; then f() { set +o pipefail; }; fi; f; npm test | tail", ["npm test=pipe:tail"]],
];

// Undefined Bash statuses are zsh-only forms. The fourth entry runs the same command with CI set.
const optionStateCases: Array<[command: string, expected: string[], bashStatus?: number, ciStatus?: number]> = [
  ["source venv/bin/activate && pytest | tail -5", ["pytest=pipe:tail"], 0],
  ['eval "$(ssh-agent)"; npm test | tail', ["npm test=pipe:tail"], 0],
  ["set -o pipefail; trap 'echo done' EXIT; npm test | tail", ["npm test=seen"], 7],
  ["set -o pipefail; shopt -q nullglob; npm test | tail", ["npm test=seen"], 7],
  ["prepare() { cd . || return 1; set -o pipefail; }; prepare && npm test | tail", ["npm test=seen"], 7],
  ['if [ -n "$CI" ]; then set -o pipefail; fi; npm test | tail', ["npm test=pipe:tail"], 0, 7],
  ['if [ -n "$CI" ]; then set -o pipefail; else eval "set -o pipefail"; fi; npm test | tail', ["npm test=seen"], 7, 7],
  ['if [ -n "$CI" ]; then set +o pipefail; else eval "set -o pipefail"; fi; npm test | tail', ["npm test=pipe:tail"], 7, 0],
  ['if [ -n "$CI" ]; then set -e; fi; npm test; echo done', ["npm test=sequence:echo"], 0, 7],
  ['if [ -n "$CI" ]; then set -e; else eval "set -e"; fi; npm test; echo done', ["npm test=seen"], 7, 7],
  ['if [ -n "$CI" ]; then set +e; else eval "set -e"; fi; npm test; echo done', ["npm test=sequence:echo"], 7, 0],
  ['eval "set -o pipefail"; npm test | tail', ["npm test=seen"], 7],
  ["command set -o pipefail; npm test | tail", ["npm test=seen"], 7],
  ["on() { emulate -L zsh && setopt pipefail; }; on && npm test | tail", ["npm test=seen"]],
  ["set -o pipefail; emulate zsh; npm test | tail", ["npm test=seen"]],
  ["(set -o pipefail; npm test) | tail", ["npm test=pipe:tail"], 0],
  ["set -eo pipefail; { set +e; npm test | tail; }; echo done", ["npm test=sequence:echo"], 0],
  ["set -o pipefail; for a in 1; do for b in 1; do set +o pipefail; break 2; done; builtin set -o pipefail; done; npm test | tail", ["npm test=seen"], 0],
];

const table: Record<string, Array<[string, string[]]>> = {
  "not masked": [
    ["npm test", ["npm test=seen"]],
    ["npm test > out.log 2>&1", ["npm test=seen"]],
    ["npm test &> out.log", ["npm test=seen"]],
    ["cd a && npm test", ["npm test=seen"]],
    ["cd a; npm test", ["npm test=seen"]],
    ["npm test && echo ok", ["npm test=seen"]],
    ["npm test;", ["npm test=seen"]],
    ["npm test\n", ["npm test=seen"]],
    ["cat x | npm test", ["npm test=seen"]],
    ["npm test && npm run lint", ["npm test=seen", "npm lint=seen"]],
    ["(cd a && npm test)", ["npm test=seen"]],
    ["npm test && git log | head -3", ["npm test=seen"]],
    ["for d in a b; do npm test; done", ["npm test=seen"]],
    ["if [ -f x ]; then npm test; else echo no; fi", ["npm test=seen"]],
  ],
  "opted out: the mask is still reported": [
    ["npm test | tail # pipefail: ok", ["npm test=pipe:tail+opted-out"]],
    ["npm test; echo done # pipefail: ok", ["npm test=sequence:echo+opted-out"]],
    ["npm test # pipefail: ok", ["npm test=seen+opted-out"]],
    ["npm test | tail # last lines # pipefail: ok\nls", ["npm test=pipe:tail+opted-out"]],
  ],
  "the opt-out marker only works in a comment": [
    ["echo '# pipefail: ok'; npm test | tail", ["npm test=pipe:tail"]],
    ['npm test | grep "# pipefail: ok"', ["npm test=pipe:grep"]],
    ["npm test | tail; echo a#pipefail: ok", ["npm test=pipe:tail"]],
    ["cat > notes <<EOF\n# pipefail: ok\nEOF\nnpm test | tail", ["npm test=pipe:tail"]],
  ],
  pipe: [
    ["npm test 2>&1 | tail -20", ["npm test=pipe:tail"]],
    ["npm test |& tail", ["npm test=pipe:tail"]],
    ["npm test 2>&1 | tee log", ["npm test=pipe:tee"]],
    ["npm test \\\n  2>&1 \\\n  | grep -v ok", ["npm test=pipe:grep"]],
    ["cd a && npm test | tail", ["npm test=pipe:tail"]],
    ["(cd a && npm test) | tail", ["npm test=pipe:tail"]],
    ["(npm test && echo ok) 2>&1 | tail", ["npm test=pipe:tail"]],
    ["{ npm test; } | tail", ["npm test=pipe:tail"]],
    ["for d in a b; do npm test; done | tail", ["npm test=pipe:tail"]],
    ["for d in a b; do\n  (cd $d && npm test 2>&1 | tail -3)\ndone", ["npm test=pipe:tail"]],
    ["timeout 300 npx vitest run | tail -5", ["vitest=pipe:tail"]],
    ["uv run pytest -q 2>&1 | tail -3", ["pytest=pipe:tail"]],
    ["CI=1 npm test | LC_ALL=C /usr/bin/grep x", ["npm test=pipe:grep"]],
    ["npm test | while read -r l; do echo $l; done", ["npm test=pipe:while"]],
    ["npm test && npm run lint | tail", ["npm test=seen", "npm lint=pipe:tail"]],
    ["npx tsc | tail; npx vitest run | tail", ["tsc=pipe:tail", "vitest=pipe:tail"]],
    ["npm test | tail || exit 1", ["npm test=pipe:tail"]],
    ["(npm test || exit 1) | tail", ["npm test=pipe:tail"]],
    ["{ npm test || exit 1; } | tail", ["npm test=pipe:tail"]],
    ["npm test | tail; echo $?", ["npm test=pipe:tail"]],
    ["npm test | tail; echo ${PIPESTATUS[0]}", ["npm test=pipe:tail+printed"]],
    ["npm test | tail; exit $?", ["npm test=pipe:tail"]],
    ["set +o pipefail; npm test | tail", ["npm test=pipe:tail"]],
    ["npm test | tail; set -o pipefail", ["npm test=pipe:tail"]],
    ["git commit -m \"$(cat <<'EOF'\nrun npm test | tail\nEOF\n)\" && npm test | tail", ["npm test=pipe:tail"]],
  ],
  "pipe, but the status survives": [
    ["set -o pipefail; npm test | tail", ["npm test=seen"]],
    ["set -eo pipefail; npm test | tail", ["npm test=seen"]],
    ["set -euo pipefail\nnpm test | tail", ["npm test=seen"]],
    ["set -o errexit -o pipefail; npm test | tail; echo x", ["npm test=seen"]],
    ["set -o pipefail && npm test | tail", ["npm test=seen"]],
    ["setopt pipefail; npm test | tail", ["npm test=seen"]],
    ["setopt PIPE_FAIL; npm test | tail", ["npm test=seen"]],
    ["npm test | tail; exit ${PIPESTATUS[0]}", ["npm test=seen"]],
    ['npm test | tail; exit "${pipestatus[1]}"', ["npm test=seen"]],
    ["npm test | tail; test ${PIPESTATUS[0]} -eq 0", ["npm test=seen"]],
    ["npm test | tail; [ ${PIPESTATUS[0]} -eq 0 ]", ["npm test=seen"]],
    ["npm test | tail; rc=${PIPESTATUS[0]}; echo $rc; exit $rc", ["npm test=seen"]],
  ],
  "pipe, with PIPESTATUS": [
    ['npm test 2>&1 | tail -5; echo "exit=${PIPESTATUS[0]}"', ["npm test=pipe:tail+printed"]],
    ["npm test | tail; echo ${PIPESTATUS[@]}", ["npm test=pipe:tail+printed"]],
    ['npm test | tail; echo "${PIPESTATUS[*]}"', ["npm test=pipe:tail+printed"]],
    ["npm test | tail\necho $pipestatus[1]", ["npm test=pipe:tail+printed"]],
    ["npm test | tail; echo ${pipestatus[1]}", ["npm test=pipe:tail+printed"]],
    ["npm test | tail; echo $pipestatus", ["npm test=pipe:tail+printed"]],
    ["npm test | tail && echo ${PIPESTATUS[0]}", ["npm test=pipe:tail+printed"]],
    ["(cd a && npm test) | tail; echo ${PIPESTATUS[0]}", ["npm test=pipe:tail+printed"]],
    ["cat x | npm test | tail; echo ${PIPESTATUS[1]}", ["npm test=pipe:tail+printed"]],
    ["npm test | tail; rc=${PIPESTATUS[0]}; ls; echo $rc", ["npm test=pipe:tail+printed"]],
    ["npm test | tail; (exit ${PIPESTATUS[0]})", ["npm test=seen"]],
    ["npm test | tail; exit $pipestatus[1]", ["npm test=seen"]],
    ["npm test | tail; return ${PIPESTATUS[0]}", ["npm test=seen"]],
    // the wrong stage
    ["npm test | tail; echo ${PIPESTATUS[1]}", ["npm test=pipe:tail"]],
    ["npm test | tail; exit ${PIPESTATUS[1]}", ["npm test=pipe:tail"]],
    ["npm test | tail; echo $pipestatus[2]", ["npm test=pipe:tail"]],
    ["npm test | tail; echo ${pipestatus[0]}", ["npm test=pipe:tail"]],
    ["cat x | npm test | tail; echo ${PIPESTATUS[0]}", ["npm test=pipe:tail"]],
    // another command came first
    ["npm test | tail; ls; echo ${PIPESTATUS[0]}", ["npm test=pipe:tail"]],
    ["npm test | tail; echo x; exit ${PIPESTATUS[0]}", ["npm test=pipe:tail"]],
    // the status leaves a subshell, and is then lost outside of it
    ["(npm test | tail; exit ${PIPESTATUS[0]}); echo x", ["npm test=sequence:echo"]],
  ],
  "or, with the failure in words": [
    ["npm test || echo failed", ["npm test=or:echo+printed"]],
    ['npm test > log 2>&1 || echo "exit=$?"', ["npm test=or:echo+printed"]],
    ["npm test || printf 'failed\\n'", ["npm test=or:printf+printed"]],
    ["npm test && echo PASS || echo FAIL", ["npm test=or:echo+printed"]],
    ["npm test || { echo failed; }", ["npm test=or:echo+printed"]],
    ["npm test || rc=$?; echo rc=$rc", ["npm test=or:assignment+printed"]],
    ["npm test || echo", ["npm test=or:echo"]],
    ["npm test || echo failed > /dev/null", ["npm test=or:echo"]],
    ["npm test | tail || echo failed", ["npm test=pipe:tail"]],
  ],
  or: [
    ["npm test || true", ["npm test=or:true"]],
    ["npm test || :", ["npm test=or::"]],
    ["npm test || true; echo $?", ["npm test=or:true"]],
    ["npm test && npm run lint || true", ["npm test=or:true", "npm lint=or:true"]],
    ["cat x | npm test || true", ["npm test=or:true"]],
    ["npm test || exit 0", ["npm test=or:exit"]],
    ["npm test || false || true", ["npm test=or:true"]],
  ],
  "or, but the status survives": [
    ["npm test || exit 1", ["npm test=seen"]],
    ["npm test || exit 1; echo done", ["npm test=seen"]],
    ["npm test || return 2", ["npm test=seen"]],
    ["npm test || false", ["npm test=seen"]],
    ["npm test || { echo failed; exit 1; }", ["npm test=seen"]],
    ["npm test || (echo failed; exit 1)", ["npm test=seen"]],
    ["npm test || rc=$?; echo done; exit $rc", ["npm test=seen"]],
  ],
  background: [
    ["npm test &", ["npm test=background:&"]],
    ["npm test > log 2>&1 & sleep 5", ["npm test=background:&"]],
    ["(cd a && npm test) &", ["npm test=background:&"]],
    ["npm test & wait", ["npm test=background:&"]],
    ["npm test & ls & wait $!", ["npm test=background:&"]],
    ["npm test & sleep 1; pid=$!; wait $pid", ["npm test=background:&"]],
    ["npm test & pid=$!; pid=3; wait $pid", ["npm test=background:&"]],
    ["npm test & pid=$!; wait $other", ["npm test=background:&"]],
    ["npm test & pid=$!; wait $pid; git status", ["npm test=background:&"]],
    ["npm test & pid=$!; wait $pid; ls; echo $?", ["npm test=background:&"]],
  ],
  "background, but waited for": [
    ["npm test & wait $!", ["npm test=seen"]],
    ["npm test > log 2>&1 & pid=$!; sleep 5; wait $pid", ["npm test=seen"]],
    ['npm test & pid=$!; wait "$pid"', ["npm test=seen"]],
    ["npm test & pid=$!; wait $pid; exit $?", ["npm test=seen"]],
    ["npm test > log 2>&1 & pid=$!; tail log; wait $pid; echo rc=$?", ["npm test=background:&+printed"]],
    ["npm test & wait ${!}; echo $?", ["npm test=background:&+printed"]],
    [
      "npm test & a=$!; npm run lint & b=$!; wait $a; ra=$?; wait $b; rb=$?; echo $ra $rb",
      ["npm test=background:&+printed", "npm lint=background:&+printed"],
    ],
  ],
  sequence: [
    ["npm test; echo done", ["npm test=sequence:echo"]],
    ["npm test\ngit status", ["npm test=sequence:git"]],
    ["npm test && npm run lint; echo done", ["npm test=sequence:echo", "npm lint=sequence:echo"]],
    ["npm run lint; npm test", ["npm lint=sequence:npm", "npm test=seen"]],
    ["npm test || false; echo x", ["npm test=sequence:echo"]],
    ["npm test || (exit 1); echo x", ["npm test=sequence:echo"]],
    ["for d in a b; do npm test; done; echo x", ["npm test=sequence:echo"]],
    ["for d in a b; do npm test; cd ..; done", ["npm test=sequence:cd"]],
    ["(npm test); echo x", ["npm test=sequence:echo"]],
    ["set -o pipefail; npm test | tail; echo x", ["npm test=sequence:echo"]],
    ["npm test; rc=$?; echo done", ["npm test=sequence:assignment"]],
    ["npm test; echo '$?'", ["npm test=sequence:echo"]],
    ["npm test; if true; then echo x; fi", ["npm test=sequence:if"]],
    ["npm test; exit 0", ["npm test=sequence:exit"]],
    ["(set -e); npm test; echo x", ["npm test=sequence:echo"]],
  ],
  "sequence, where $? belongs to another command": [
    [
      "pnpm -s lint && pnpm test 2>&1 | grep Tests; pnpm -s depcheck >/dev/null 2>&1; echo depcheck=$?",
      ["pnpm lint=sequence:pnpm", "pnpm test=pipe:grep"],
    ],
    ["npm test; ls; echo $?", ["npm test=sequence:ls"]],
    ["npm test; echo done; exit $?", ["npm test=sequence:echo"]],
    ["npm test; x=1; echo $?", ["npm test=sequence:assignment"]],
    ["npm test; cat log && echo $?", ["npm test=sequence:cat"]],
    ["npm test; n=$(wc -l < log; echo $?)", ["npm test=sequence:assignment"]],
    ["npm test; rc=$?; rc=0; exit $rc", ["npm test=sequence:assignment"]],
    ["npm test; rc=$?; npm run lint; rc=$?; exit $rc", ["npm test=sequence:assignment", "npm lint=seen"]],
    ["npm test; echo $? > /dev/null", ["npm test=sequence:echo"]],
  ],
  "sequence with a printed status": [
    ['npm test; echo "exit=$?"', ["npm test=sequence:echo+printed"]],
    ["npm test; echo $?", ["npm test=sequence:echo+printed"]],
    ["npm test; printf '%s\\n' \"$?\"", ["npm test=sequence:printf+printed"]],
    ["npm test > log; rc=$?; tail log; echo rc=$rc", ["npm test=sequence:assignment+printed"]],
    ["set -o pipefail; npm test | tail; echo ${PIPESTATUS[0]}", ["npm test=sequence:echo+printed"]],
    ['(npm test > log 2>&1; echo "exit=$?" >> log)', ["npm test=sequence:echo+printed"]],
    ["npm run lint && npm test; echo $?", ["npm lint=sequence:echo+printed", "npm test=sequence:echo+printed"]],
    ["(cd a && npm test); echo $?", ["npm test=sequence:echo+printed"]],
    ["npm test; { echo $?; ls; }", ["npm test=sequence:echo+printed"]],
    ["npm test; echo $? 2>/dev/null", ["npm test=sequence:echo+printed"]],
  ],
  "sequence, but the status survives": [
    ["set -e; npm test; echo done", ["npm test=seen"]],
    ["set -ex\nnpm test\necho done", ["npm test=seen"]],
    ["npm test; exit $?", ["npm test=seen"]],
    ["npm test; return $?", ["npm test=seen"]],
    ["npm test; rc=$?; echo done; exit $rc", ["npm test=seen"]],
    ["npm test > log; rc=$?; tail log; exit \"${rc}\"", ["npm test=seen"]],
    ["npm test; exit ${PIPESTATUS[0]}", ["npm test=seen"]],
    ["npm test; if [ $? -ne 0 ]; then echo bad; fi", ["npm test=seen"]],
    ["npm test; [ $? -eq 0 ] || exit 1; ls", ["npm test=seen"]],
    ["npm test; rc=$?; ls; (exit $rc)", ["npm test=seen"]],
  ],
  "a set that does not reach the check": [
    ["true && set -o pipefail | cat && npm test | tail", ["npm test=pipe:tail"]],
    ["opts() { set -o pipefail; }; npm test | tail", ["npm test=pipe:tail"]],
    ["if false; then set -o pipefail; fi\nnpm test | tail", ["npm test=pipe:tail"]],
    ["while false; do set -o pipefail; done\nnpm test | tail", ["npm test=pipe:tail"]],
    ["until true; do set -o pipefail; done\nnpm test | tail", ["npm test=pipe:tail"]],
    ["for x in; do set -o pipefail; done\nnpm test | tail", ["npm test=pipe:tail"]],
    ["case x in y) set -o pipefail;; esac\nnpm test | tail", ["npm test=pipe:tail"]],
    ["(cd . && set -o pipefail && npm test) | tail", ["npm test=pipe:tail"]],
    ["$(set -o pipefail; npm test | tail) | head", ["npm test=pipe:head"]],
    ["set -o pipefail; cd . && set +o pipefail; npm test | tail", ["npm test=pipe:tail"]],
    ["set -o pipefail; if cd .; then set +o pipefail; fi; npm test | tail", ["npm test=pipe:tail"]],
    ["set -o pipefail & npm test | tail", ["npm test=pipe:tail"]],
    ["{ set -o pipefail; } > /dev/null; npm test | tail", ["npm test=pipe:tail"]],
    ["(set -o pipefail); npm test | tail", ["npm test=pipe:tail"]],
    ["(set -o pipefail; ls); npm test | tail", ["npm test=pipe:tail"]],
    ["false && set -o pipefail; npm test | tail", ["npm test=pipe:tail"]],
    ["true || setopt pipefail; npm test | tail", ["npm test=pipe:tail"]],
    ["(set -o pipefail; npm test | tail)", ["npm test=seen"]],
    ["{ set -o pipefail; }; npm test | tail", ["npm test=seen"]],
    ["cd app && set -o pipefail && npm test | tail", ["npm test=seen"]],
    ["cd app && set -o pipefail && (npm test | tail)", ["npm test=seen"]],
    ["cd app && set -o pipefail && ls && npm test | tail && echo done", ["npm test=seen"]],
    ["true || set -o pipefail && npm test | tail", ["npm test=pipe:tail"]],
    ["cd app && set -o pipefail || npm test | tail", ["npm test=pipe:tail"]],
    ["cd app && set -o pipefail && ls || npm test | tail", ["npm test=pipe:tail"]],
    ["cd app && set -o pipefail && ls; npm test | tail", ["npm test=pipe:tail"]],
  ],
  "pipefail holds on every path to the pipeline": [
    ["cd . && { set -o pipefail; } && npm test | tail", ["npm test=seen"]],
    ["cd . && set -o pipefail || exit 1; npm test | tail", ["npm test=seen"]],
    ["set -o pipefail; (set +o pipefail; npm test) | tail", ["npm test=seen"]],
  ],
  "pipefail flags, function calls, and condition status": pipefailInBash,
  "option state across commands and branches": optionStateCases.map(([command, expected]) => [command, expected]),
  "uncertain option changes and unrelated commands": [
    ['set -o pipefail; eval "$X"; npm test | tail', ["npm test=seen"]],
    ['source "$X"; npm test | tail', ["npm test=pipe:tail"]],
    ['set -o pipefail; . "$X"; npm test | tail', ["npm test=seen"]],
    ['. "$errexit_file"; npm test; echo done', ["npm test=seen"]],
    ['"$helper" unrelated; npm test | tail', ["npm test=pipe:tail"]],
    ['"$helper" "set -o pipefail"; npm test | tail', ["npm test=seen"]],
    ["enable echo; time true; ! false; npm test | tail", ["npm test=pipe:tail"]],
    ["set -o pipefail; set +oZ pipefail; npm test | tail", ["npm test=seen"]],
    ['set "$X"; npm test | tail', ["npm test=seen"]],
    ['set -o "$X"; npm test | tail', ["npm test=seen"]],
    ['shopt -so "$option"; npm test | tail', ["npm test=seen"]],
    ["emulate zsh; unsetopt pipefail; npm test | tail", ["npm test=seen"]],
    ["setopt pipefail; unsetopt nullglob; npm test | tail", ["npm test=seen"]],
    ["set -o pipefail; f() { f; }; f; npm test | tail", ["npm test=seen"]],
    ["set -o pipefail; f() { case x in x) set +o pipefail;; esac; }; f; npm test | tail", ["npm test=seen"]],
    ["on() { set -o pipefail; }; unset -f on; on; npm test | tail", ["npm test=seen"]],
    ["on() { set -o pipefail; }; if maybe; then on() { :; }; fi; on; npm test | tail", ["npm test=seen"]],
    ["prepare() { cd app || return 1; set -o pipefail; }; prepare && npm test | tail", ["npm test=seen"]],
    ["prepare() { cd app || return 1; set -o pipefail; }; prepare || npm test | tail", ["npm test=pipe:tail"]],
    ["prepare() { cd app && return 0; set -o pipefail; return 1; }; prepare && npm test | tail", ["npm test=pipe:tail"]],
    ['set -o pipefail; for a in 1; do for b in 1; do continue "$n"; done; set +o pipefail; done; npm test | tail', ["npm test=pipe:tail"]],
    ["'X=bad' set -o pipefail; npm test | tail", ["npm test=seen"]],
    ['set "$flags"; set +o pipefail; npm test | tail', ["npm test=pipe:tail"]],
  ],
  "substitutions that can execute their output": [
    ["set -o pipefail; $(npm test 2>/dev/null) | cat", ["npm test=pipe:cat"]],
    ["set -o pipefail; $(npm test >/dev/null >result) | cat", ["npm test=pipe:cat"]],
    ["set -o pipefail; $(npm test '>/dev/null') | cat", ["npm test=pipe:cat"]],
  ],
  "nothing to analyse": [
    ["ls | tail", []],
    ['echo "npm test" | tail', []],
    ["cat <<EOF | tail\nnpm test\nEOF", []],
    ["cat > run.sh <<'EOF'\n#!/bin/sh\nnpm test | tail\nEOF\nchmod +x run.sh", []],
    ["if npm test; then echo ok; fi", []],
    ["if cd a && npm test; then echo ok; fi", []],
    ["while ! npm test | tail; do sleep 1; done", []],
    ["out=$(npm test 2>&1 | tail)", []],
    ["check() { npm test | tail; }", []],
    ["check() {\n  npm test\n}\nls", []],
    ["case $x in test|t) npm test | tail;; esac", []],
    ["bash -c 'npm test | tail'", []],
    ["# npm test | tail", []],
    ["", []],
    ["| && ; ) } done fi", []],
  ],
};

describe.each(Object.entries(table))("analyzeCommand: %s", (_name, cases) => {
  test.each(cases)("%j", (command, expected) => {
    expect(summary(command)).toEqual(expected);
  });
});

test("pipefail reachability matches Bash for the supported forms", ({ skip }) => {
  const cwd = tempDir();
  write(join(cwd, "venv/bin/activate"), ":\n");
  const env = { PATH: process.env.PATH, HOME: cwd, LC_ALL: "C" };
  const bash = (command: string) => spawnSync("bash", ["--noprofile", "--norc", "-c", command], {
    cwd, env, encoding: "utf8", timeout: 5_000,
  });
  const probe = bash(":");
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    skip();
    return;
  }
  expect(probe.error).toBeUndefined();
  expect(probe.status).toBe(0);

  const bashStatus = (command: string) => {
    const result = bash(`npm() { return 7; }\npytest() { return 7; }\nssh-agent() { echo :; }\n${command}`);
    expect(result.error, command).toBeUndefined();
    expect(result.signal, command).toBeNull();
    return result.status;
  };

  const fixR3 = [
    "true && set -o pipefail | cat && npm test | tail",
    "opts() { set -o pipefail; }; npm test | tail",
    "if false; then set -o pipefail; fi\nnpm test | tail",
    "while false; do set -o pipefail; done\nnpm test | tail",
    "until true; do set -o pipefail; done\nnpm test | tail",
    "for x in; do set -o pipefail; done\nnpm test | tail",
    "case x in y) set -o pipefail;; esac\nnpm test | tail",
    "(cd . && set -o pipefail && npm test) | tail",
    // Use cat in place of head and cd . in place of cd app to keep the Bash commands self-contained.
    "$(set -o pipefail; npm test | tail) | cat",
    "set -o pipefail; cd . && set +o pipefail; npm test | tail",
    "set -o pipefail; npm test | tail",
    "set -euo pipefail\nnpm test | tail",
    "cd . && set -o pipefail && npm test | tail",
    "(set -o pipefail; npm test | tail)",
    "cd . && { set -o pipefail; } && npm test | tail",
    "cd . && set -o pipefail || exit 1; npm test | tail",
    "set -o pipefail; (set +o pipefail; npm test) | tail",
  ];
  for (const command of new Set([...fixR3, ...pipefailInBash.map(([line]) => line)])) {
    const runs = analyzeCommand(command);
    expect(runs, command).toHaveLength(1);
    expect(runs[0]!.mask === null, command).toBe(bashStatus(command) === 7);
  }
  for (const [command, expected, status, ciStatus] of optionStateCases) {
    if (status === undefined) continue;
    expect(bashStatus(command), command).toBe(status);
    if (ciStatus !== undefined) expect(bashStatus(`CI=1\n${command}`), command).toBe(ciStatus);
    expect(summary(command), command).toEqual(expected);
  }

  const cdAppCases = [
    "cd app && set -o pipefail && ls || npm test | tail",
    "cd app && set -o pipefail && ls; npm test | tail",
  ];
  for (const command of cdAppCases) {
    expect(bashStatus(command), command).toBe(0);
    expect(summary(command), command).toEqual(["npm test=pipe:tail"]);
  }
  write(join(cwd, "app/.keep"), "");
  // Fail ls so the pipeline is reached after pipefail has been enabled in both cases.
  for (const command of cdAppCases) {
    expect(bashStatus(`ls() { return 1; }\n${command}`), command).toBe(7);
  }
});

test("bounds the work of option analysis across 64 nested loops", () => {
  const command = "for x in 1; do set -o pipefail; ".repeat(64) + "set +o pipefail; " +
    "done; ".repeat(64) + "set +o pipefail; npm test | tail";
  const start = performance.now();
  const result = summary(command);
  const elapsed = performance.now() - start;
  expect(result).toEqual(["npm test=seen"]);
  expect(elapsed).toBeLessThan(50);
});

test.each([
  ['if [ -n "$CI" ]; then set -o pipefail; fi; npm test | tail', "pipefail", Option.On | Option.Off],
  ['if [ -n "$CI" ]; then set -e; fi; npm test', "errexit", Option.On | Option.Off],
  ['if [ -n "$CI" ]; then set -o pipefail; else eval "set -o pipefail"; fi; npm test | tail', "pipefail", Option.On | Option.Opaque],
  ['if [ -n "$CI" ]; then set +o pipefail; else eval "set -o pipefail"; fi; npm test | tail', "pipefail", Option.Off | Option.Opaque],
  ["on() { emulate -L zsh && setopt pipefail; }; on && npm test | tail", "pipefail", Option.Opaque],
  ["set -o pipefail; emulate zsh; npm test | tail", "pipefail", Option.Opaque],
  ["set -o pipefail; for a in 1; do for b in 1; do set +o pipefail; break 2; done; set -o pipefail; done; npm test | tail", "pipefail", Option.On | Option.Opaque],
] as const)("keeps the reachable option values at the final check: %s", (command, option, expected) => {
  const tree = parseTree(splitCommand(command));
  const pipeline = tree.root.items.at(-1)!.andOr.parts.at(-1)!.pipeline;
  expect(pipelineOptions(tree).before.get(pipeline)?.[option]).toBe(expected);
});

test("CheckRun carries kind, tool and the trimmed segment", () => {
  expect(analyzeCommand("(cd a &&  CI=1 npm test 2>&1 ) | tail -5")).toEqual([
    {
      kind: "test",
      tool: "npm test",
      segment: "CI=1 npm test 2>&1",
      mask: { type: "pipe", by: "tail" },
      exitPrinted: false,
    },
  ]);
});

test("isLost is false for seen and printed runs only", () => {
  const lost = (c: string) => analyzeCommand(c).map(isLost);
  expect(lost("npm test")).toEqual([false]);
  expect(lost("npm test; echo $?")).toEqual([false]);
  expect(lost("npm test; echo x")).toEqual([true]);
  expect(lost("npm test | tail; echo $?")).toEqual([true]);
});

describe("suggestFix", () => {
  const fix = (c: string) => suggestFix(c, analyzeCommand(c));
  test.each([
    "npm test 2>&1 | tail -20",
    "npm test 2>&1 | tail -5",
    "npm test | tee out.log",
    "npm test | LC_ALL=C sort | uniq -c | cat",
    "npm test | tee log",
    "npm test | sed 's/a/q/'",
    "cd a && npm test | tail",
    "npm test | tail; echo $?",
  ])("adds pipefail: %s", (c) => {
    expect(fix(c)).toBe(`set -o pipefail; ${c}`);
    expect(analyzeCommand(fix(c)!).some(isLost)).toBe(false);
  });

  // Under pipefail these would turn a passing check into a failure.
  const log = (check: string, rest: string) => `L=$(mktemp); ${check}; rc=$?; ${rest}; (exit $rc)`;
  test.each([
    ['tsc --noEmit 2>&1 | grep -c "error TS"', log('tsc --noEmit > "$L" 2>&1', 'grep -c "error TS" < "$L"')],
    ['npm run lint 2>&1 | grep -E "error|warning"', log('npm run lint > "$L" 2>&1', 'grep -E "error|warning" < "$L"')],
    ["npm test | grep -E 'FAIL|passed'", log('npm test > "$L" 2>&1', "grep -E 'FAIL|passed' < \"$L\"")],
    ["npm test | head -5", log('npm test > "$L" 2>&1', 'head -5 < "$L"')],
    ["npm test | awk 'NR==1{print; exit}'", log('npm test > "$L" 2>&1', "awk 'NR==1{print; exit}' < \"$L\"")],
    ["npm test | { head -5; }", log('npm test > "$L" 2>&1', '{ head -5; } < "$L"')],
    ["npm test |& (head -5; cat)", log('npm test > "$L" 2>&1', '(head -5; cat) < "$L"')],
    ["npm test | less", log('npm test > "$L" 2>&1', 'less < "$L"')],
    ["npm test | more", log('npm test > "$L" 2>&1', 'more < "$L"')],
    ["npm test | grep -q FAIL", log('npm test > "$L" 2>&1', 'grep -q FAIL < "$L"')],
    ["npm test | grep FAIL | head -3", log('npm test > "$L" 2>&1', 'grep FAIL < "$L" | head -3')],
    ["npm test | tail | grep x", log('npm test > "$L" 2>&1', 'tail < "$L" | grep x')],
    ["npm test | sed 5q", log('npm test > "$L" 2>&1', 'sed 5q < "$L"')],
    ["npm test | sed '/x/q'", log('npm test > "$L" 2>&1', "sed '/x/q' < \"$L\"")],
    ["npm test | tee >(head -3)", log('npm test > "$L" 2>&1', 'tee >(head -3) < "$L"')],
    ["npm test | acme-filter", log('npm test > "$L" 2>&1', 'acme-filter < "$L"')],
    ["npm test 2>/dev/null | head", log('npm test 2>/dev/null > "$L"', 'head < "$L"')],
    ["cd a && npm test 2>&1 | grep x && ls", 'L=$(mktemp); cd a && npm test > "$L" 2>&1; rc=$?; grep x < "$L"; (exit $rc) && ls'],
    ["(cd a && npm test) 2>&1 | head", log('(cd a && npm test) > "$L" 2>&1', 'head < "$L"')],
    ["(cd a && npm test | head)", 'L=$(mktemp); (cd a && npm test > "$L" 2>&1; rc=$?; head < "$L"; (exit $rc))'],
    ["npm test \\\n  2>&1 | \\\n  head # top", 'L=$(mktemp); npm test > "$L" 2>&1; rc=$?; head < "$L"; (exit $rc) # top'],
    [
      "tsc | grep a && npm test | grep b",
      'L=$(mktemp); tsc > "$L" 2>&1; rc=$?; grep a < "$L"; (exit $rc) && npm test > "$L" 2>&1; rc=$?; grep b < "$L"; (exit $rc)',
    ],
    // pipefail would reach the other pipeline as well
    ["ps | grep x; npm test | tail", 'L=$(mktemp); ps | grep x; npm test > "$L" 2>&1; rc=$?; tail < "$L"; (exit $rc)'],
  ])("goes through a file: %j", (c, expected) => {
    expect(fix(c)).toBe(expected);
    expect(analyzeCommand(expected).map((r) => r.mask)).toEqual(analyzeCommand(c).map(() => null));
  });
  test.each([
    "npm test | tail -f",
    "npm test 2>&1 >/dev/null | grep x",
    "npm test | head; git status",
    "cat <<EOF\nx\nEOF\nnpm test | head",
    'npm test | tail; echo "exit=${PIPESTATUS[0]}"',
    "npm test || true",
    "npm test; echo x",
    "npm test &",
    "npm test | tail; echo x",
    "npm test",
  ])("offers no rewrite: %s", (c) => {
    expect(fix(c)).toBeUndefined();
  });
});

test("a timed group is still a group", () => {
  expect(analyzeCommand("time (npm test | tail)")).toMatchObject([{ segment: "npm test", mask: { by: "tail" } }]);
});

test("absurd nesting is ignored, not fatal", () => {
  for (const open of ["$(", '"$(', "(", "${", "<(a "]) expect(analyzeCommand(open.repeat(20_000))).toEqual([]);
});
