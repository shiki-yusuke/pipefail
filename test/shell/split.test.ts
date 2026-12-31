import { describe, expect, test } from "vitest";
import { stripHeredocs } from "../../src/shell/heredoc.js";
import { splitCommand } from "../../src/shell/split.js";

describe("stripHeredocs", () => {
  test.each<[string, string, string]>([
    ["no heredoc", "npm test | tail", "npm test | tail"],
    ["plain", "cat <<EOF > f\nnpm test | tail\nEOF\necho hi", "cat <<EOF > f\necho hi"],
    ["single-quoted", "cat <<'EOF'\npytest\nEOF\nls", "cat <<'EOF'\nls"],
    ["double-quoted", 'cat <<"END"\npytest\nEND\nls', 'cat <<"END"\nls'],
    ["tab-indented", "cat <<-EOF\n\tpytest\n\tEOF\nls", "cat <<-EOF\nls"],
    ["blank-indented", "cat <<~EOF\n  pytest\n  EOF\nls", "cat <<~EOF\nls"],
    ["delimiter that starts with a digit", "cat <<123\nnpm test | tail\n123\nls", "cat <<123\nls"],
    ["delimiter !", "cat <<!\nnpm test | tail\n!\nls", "cat <<!\nls"],
    ["delimiter that starts with _, - or .", "cat <<_A <<'-B' <<.C\nx\n_A\n-B\n.C\nls", "cat <<_A <<'-B' <<.C\nls"],
    ["indented terminator does not close a plain heredoc", "cat <<EOF\n  EOF\nnpm test\nEOF\nls", "cat <<EOF\nls"],
    ["two on one line", "cat <<A <<B\n1\nA\n2\nB\nls", "cat <<A <<B\nls"],
    ["unterminated swallows the rest", "cat <<EOF\nnpm test\nls", "cat <<EOF\n"],
    ["quotes inside the body", "cat <<EOF\ndon't\nEOF\nls", "cat <<EOF\nls"],
    ["here-string is not a heredoc", "cat <<<EOF\nnpm test", "cat <<<EOF\nnpm test"],
    ["shift is not a heredoc", "echo $((1 << N))\nnpm test", "echo $((1 << N))\nnpm test"],
    ["shift in an arithmetic command is not a heredoc", "((x = 1 << 3))\nnpm test", "((x = 1 << 3))\nnpm test"],
    ["operator inside quotes", "echo '<<EOF'\nnpm test", "echo '<<EOF'\nnpm test"],
    ["operator inside a comment", "# see <<EOF\nnpm test", "# see <<EOF\nnpm test"],
    [
      "inside a command substitution in double quotes",
      "git commit -m \"$(cat <<'EOF'\nfix: don't | run pytest\nEOF\n)\" && ls",
      "git commit -m \"$(cat <<'EOF'\n)\" && ls",
    ],
  ])("%s", (_name, input, expected) => {
    expect(stripHeredocs(input)).toBe(expected);
  });
});

describe("splitCommand", () => {
  test.each<[string, Array<[string, string]>]>([
    ["npm test", [["npm test", ""]]],
    ["npm test 2>&1 | tail -20", [["npm test 2>&1", "|"], ["tail -20", ""]]],
    ["npm test |& tail", [["npm test", "|&"], ["tail", ""]]],
    ["a && b || c; d", [["a", "&&"], ["b", "||"], ["c", ";"], ["d", ""]]],
    ["a\nb\n", [["a", "\n"], ["b", ""]]],
    ["a & b", [["a", "&"], ["b", ""]]],
    ["npm test &> out.log", [["npm test &> out.log", ""]]],
    ["npm test >& out.log", [["npm test >& out.log", ""]]],
    ["npm test >| out.log", [["npm test >| out.log", ""]]],
    ["echo 'a | b; c'", [["echo 'a | b; c'", ""]]],
    ['echo "a && b" | cat', [['echo "a && b"', "|"], ["cat", ""]]],
    ['echo "say \\"hi | there\\"" ; b', [['echo "say \\"hi | there\\""', ";"], ["b", ""]]],
    ["echo a\\|b", [["echo a\\|b", ""]]],
    ["x=$(npm test | tail); echo $x", [["x=$(npm test | tail)", ";"], ["echo $x", ""]]],
    ["echo `a | b` && c", [["echo `a | b`", "&&"], ["c", ""]]],
    ["npm test \\\n  | tail", [["npm test", "|"], ["tail", ""]]],
    ["npm test |\n  tail", [["npm test", "|"], ["tail", ""]]],
    ["npm test # then | tail\nls", [["npm test", "\n"], ["ls", ""]]],
    ["# npm test | tail", []],
    ["echo a#b | c", [["echo a#b", "|"], ["c", ""]]],
    ["diff <(a | b) c", [["diff <(a | b) c", ""]]],
    ["[[ a || b ]] && c", [["[[ a || b ]]", "&&"], ["c", ""]]],
    ["echo ${x:-a|b}; c", [["echo ${x:-a|b}", ";"], ["c", ""]]],
    ["echo $'it\\'s | x'; c", [["echo $'it\\'s | x'", ";"], ["c", ""]]],
    ["cat <<EOF\nnpm test | tail\nEOF\nls", [["cat <<EOF", "\n"], ["ls", ""]]],
    ["", []],
  ])("%j", (input, expected) => {
    expect(splitCommand(input).map((s) => [s.text, s.next])).toEqual(expected);
  });
});
