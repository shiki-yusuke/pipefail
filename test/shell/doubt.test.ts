import { expect, test } from "vitest";
import { analyzeCommand, doubtedKinds, traceRuns } from "../../src/shell/analyze.js";
import { hasDoubtfulOptions } from "../../src/shell/doubt.js";
import { suggestFix } from "../../src/shell/fix.js";
import { splitCommand } from "../../src/shell/split.js";
import { parseTree } from "../../src/shell/tree.js";

const doubtful = (command: string): boolean => hasDoubtfulOptions(parseTree(splitCommand(command)), command);

test.each([
  ...[0xa0, 0x3000, 0x0d, 0x0b, 0x0c].map((code) => `set${String.fromCharCode(code)}-o pipefail; npm test | tail`),
  "set x -o pipefail; npm test | tail",
  "set -o pipefail x; npm test | tail",
  "set pipefail; npm test | tail",
  "set -e x; npm test | tail",
  "set -o nopipefail; npm test | tail",
  "set -o pipefail; set -o nopipefail; npm test | tail",
  "true && set -o nopipefail; npm test | tail",
  "set -o noerrexit; npm test | tail",
  "set -o nonesuch; npm test | tail",
  "set -o bad -o pipefail; npm test | tail",
  "set +opipefail; npm test | tail",
  "set -o pipefail; set +opipefail; npm test | tail",
  "set -opipefail; npm test | tail",
  "set -eZ; npm test | tail",
  "set +o +o pipefail; npm test | tail",
  "set -o; npm test | tail",
  "set -eo; npm test | tail",
  `set -o pipefail${String.fromCharCode(0xa0)}; npm test | tail`,
  `set -o pipefail${String.fromCharCode(0x0d)}\nnpm test | tail`,
  `set -o pipefail; npm test${String.fromCharCode(0x3000)}| tail`,
  "true && set -o pipefail | cat && npm test | tail",
  "opts() { set -o pipefail; }; npm test | tail",
  "if false; then set -o pipefail; fi\nnpm test | tail",
  "(cd . && set -o pipefail && npm test) | tail",
  "(set -o pipefail; npm test) | tail",
  "set -o pipefail; cd . && set +o pipefail; npm test | tail",
  "cd . && { set -o pipefail; } && npm test | tail",
  "set -o pipefail; (set +o pipefail; npm test) | tail",
  "set -o pipefail; if cd .; then set +o pipefail; fi; npm test | tail",
  "set -o pipefail & npm test | tail",
  "set -o pipefail && true & npm test | tail",
  "{ set -o pipefail; } > /dev/null; npm test | tail",
  "while false; do set -o pipefail; done\nnpm test | tail",
  "until true; do set -o pipefail; done\nnpm test | tail",
  "while set -e; do npm test | tail; done",
  "for x in; do set -o pipefail; done\nnpm test | tail",
  "case x in y) set -o pipefail;; esac\nnpm test | tail",
  "$(set -o pipefail; npm test | tail) | head",
  "if set -o pipefail; then npm test | tail; fi",
  "if false; then :; elif set -o pipefail; then npm test | tail; fi",
  'if [ -n "$CI" ]; then set -o pipefail; fi; npm test | tail',
  'if [ -n "$CI" ]; then set -o pipefail; else eval "set -o pipefail"; fi; npm test | tail',
  'if [ -n "$CI" ]; then set +o pipefail; else eval "set -o pipefail"; fi; npm test | tail',
  'if [ -n "$CI" ]; then set -e; fi; npm test; echo done',
  'if [ -n "$CI" ]; then set -e; else eval "set -e"; fi; npm test; echo done',
  'if [ -n "$CI" ]; then set +e; else eval "set -e"; fi; npm test; echo done',
  "prepare() { cd . || return 1; set -o pipefail; }; prepare && npm test | tail",
  "on() { emulate -L zsh && setopt pipefail; }; on && npm test | tail",
  "set -eo pipefail; { set +e; npm test | tail; }; echo done",
  "set -o pipefail; for a in 1; do for b in 1; do set +o pipefail; break 2; done; builtin set -o pipefail; done; npm test | tail",
  "'set' -e; npm test | tail",
  String.raw`\set -e; npm test | tail`,
  'eval "set -o pipefail"; npm test | tail',
  "command set -e; npm test | tail",
  "command set -o pipefail; npm test | tail",
  "! set -e; npm test | tail",
  "X=1 set -e; npm test | tail",
  "bash -c 'set -e; x'; npm test | tail",
  "trap 'set +e' EXIT; npm test | tail",
  "npm config set a b; npm test | tail",
  'grep -n "set" f; npm test | tail',
  "set -o pipefail; emulate zsh; npm test | tail",
  "shopt -so pipefail; npm test | tail",
  "set -o pipefail; shopt -q nullglob; npm test | tail",
  "set -o pipefail; shopt -s nullglob; npm test | tail",
  "set -o pipefail; shopt -u -o pipefail; npm test | tail",
  "setopt nopipefail; npm test | tail",
  "setopt _N_o_PipeFail; npm test | tail",
  "unsetopt no_pipefail; npm test | tail",
  "setopt; npm test | tail",
  "unsetopt; npm test | tail",
  "set -- a b; npm test | tail",
  "set -o pipefail 2>/dev/null && npm test | tail",
  "set -o PIPEFAIL; npm test | tail",
  'set -"$X"; npm test | tail',
  "true || set +e; npm test | tail",
  "true && set -o pipefail +e; npm test | tail",
  "true && unsetopt pipefail; npm test | tail",
  "npm test | tail; npm config set a b",
])("omits all runs when options are doubtful: %s", (command) => {
  expect(doubtful(command)).toBe(true);
  expect(traceRuns(command).traced).toEqual([]);
  const runs = analyzeCommand(command);
  expect(runs).toEqual([]);
  expect(suggestFix(command, runs)).toBeUndefined();
});

test.each([
  ["set -o pipefail", null],
  ["set -euo pipefail", null],
  ["set -eo pipefail", null],
  ["set -e -o pipefail", null],
  ["set -o errexit -o nounset -o pipefail", null],
  ["set -o noclobber -o noglob -o pipefail", null],
  ["set -eu", { type: "pipe", by: "tail" }],
  ["set -e", { type: "pipe", by: "tail" }],
  [" \tset\t-o \tpipefail\t ", null],
])("keeps main's piped check verdict after %j", (setting, mask) => {
  const command = `${setting}; npm test | tail`;
  expect(doubtful(command)).toBe(false);
  expect(analyzeCommand(command)).toEqual([
    { kind: "test", tool: "npm test", segment: "npm test", mask, exitPrinted: false },
  ]);
});

// The archived analyzer table and the comparison fixture also pin these verdicts.
test.each([
  "set +o pipefail; npm test | tail",
  "npm test | tail; set -o pipefail",
  "git commit -m \"$(cat <<'EOF'\nrun npm test | tail\nEOF\n)\" && npm test | tail",
  "set -o pipefail; npm test | tail",
  "set -eo pipefail; npm test | tail",
  "set -euo pipefail\nnpm test | tail",
  "set -o errexit -o pipefail; npm test | tail; echo x",
  "set -o pipefail && npm test | tail",
  "setopt pipefail; npm test | tail",
  "setopt PIPE_FAIL; npm test | tail",
  "set -o pipefail; npm test | tail; echo x",
  "set -o pipefail; npm test | tail; echo ${PIPESTATUS[0]}",
  "set -e; npm test; echo done",
  "set -ex\nnpm test\necho done",
  "false && set -o pipefail; npm test | tail",
  "true || setopt pipefail; npm test | tail",
  "cd app && set -o pipefail && npm test | tail",
  "cd app && set -o pipefail && (npm test | tail)",
  "cd app && set -o pipefail && ls && npm test | tail && echo done",
  "true || set -o pipefail && npm test | tail",
  "cd app && set -o pipefail || npm test | tail",
  "cd app && set -o pipefail && ls || npm test | tail",
  "cd app && set -o pipefail && ls; npm test | tail",
])("keeps main's option analysis: %s", (command) => {
  expect(doubtful(command)).toBe(false);
});

test.each([
  ["git remote set-url; npm test | tail", "tail"],
  ["helm --set a=b; npm test | tail", "tail"],
  ["$set; npm test | tail", "tail"],
  ["${set}; npm test | tail", "tail"],
  ["reset; npm test | tail", "tail"],
  ["./set; npm test | tail", "tail"],
  ["set=1; npm test | tail", "tail"],
  ["obj.set; npm test | tail", "tail"],
  ["setup; npm test | tail", "tail"],
  ["unset X; npm test | tail", "tail"],
  ["cd ~/oss/pipefail && npm test | tail", "tail"],
  ["npm test | grep pipefail", "grep"],
  ["cat > run.sh <<'EOF'\nset -euo pipefail\nEOF\nnpm test | tail", "tail"],
  ["cd . && set -o pipefail || exit 1; npm test | tail", "tail"],
  ["set; npm test | tail", "tail"],
  ["setopt _; npm test | tail", "tail"],
  ["setopt PIPE_FAIL; unsetopt PiPe_FaIl || true; npm test | tail", "tail"],
  ["source venv/bin/activate && pytest | tail -5", "tail"],
  ['eval "$(ssh-agent)"; npm test | tail', "tail"],
])("keeps a pipe mask when the command can be analysed: %s", (command, by) => {
  expect(doubtful(command)).toBe(false);
  expect(analyzeCommand(command).map((run) => run.mask)).toEqual([{ type: "pipe", by }]);
});

test("keeps main's verdict when a trap body contains no option candidate", () => {
  const command = "set -o pipefail; trap 'echo done' EXIT; npm test | tail";
  expect(doubtful(command)).toBe(false);
  expect(analyzeCommand(command).map((run) => run.mask)).toEqual([null]);
});

test("returns each attempted check kind once, only for doubtful commands", () => {
  const command = "(set -e; npm test; npm run lint; npm test); f() { npm run build; }";
  expect(analyzeCommand(command)).toEqual([]);
  expect(doubtedKinds(command)).toEqual(["test", "lint"]);
  expect(doubtedKinds("npm test | tail")).toEqual([]);
  expect(doubtedKinds("npm config set a b")).toEqual([]);
});
