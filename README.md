# pipefail

**`npm test | tail` exits 0 even when the tests fail.** Find out how often your coding agent
did that, and stop it.

```
npx pipefail demo   # see the report on bundled synthetic data
npx pipefail        # scan your own last 30 days of Claude Code, locally
```

![64% of my coding agent's test, lint and build runs lost their exit code](assets/card.svg)

<sub>One person, one machine, 30 days. [How this was counted](#what-it-found-on-my-machine).</sub>

Agents like to run checks as `npm test 2>&1 | tail -20`. The exit status of a pipeline is the
status of its last command, so this exits 0 even when the tests fail. The harness reports
success, and only the model's reading of a truncated log stands between you and a false
"all tests pass".

```
$ npx pipefail demo
pipefail 0.1.0 — did your agent actually see the exit code?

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
```

The numbers above come from the synthetic transcripts bundled with the package.

## What it found on my machine

Thirty days of my own Claude Code sessions: 94 sessions, 7,214 shell commands, 1,138 check runs.

| | runs | share |
|---|---:|---:|
| exit code seen | 12 | 1% |
| exit code printed as text (`echo "exit=$?"`) | 397 | 35% |
| exit code lost | 729 | 64% |

- The 35% is there because my agent instructions already say to print the exit code.
- Of the 729 lost runs, 668 were piped into `tail` or `grep`.
- In 148 of them the output showed a failure while the command exited 0. I read six, picked at
  random. All six were real failures behind `| tail` or `| grep`.
- In 185 the output showed a pass. In the other 396 pipefail could not tell: the pipe had filtered
  the summary away, one command held several runs, or the job ran in the background.
- pipefail found no case where the agent went on to say the checks passed without running them
  again. Only its reading of a filtered log made that so.

One person, one machine. Run it on yours.

The pattern is not mine alone. See
[anthropics/claude-code#104504](https://github.com/anthropics/claude-code/issues/104504).

## Try it

```
npx pipefail
```

This scans the Claude Code transcripts of the last 30 days on your machine. Needs Node 20 or later.

| Option | |
|---|---|
| `--days N`, `--all` | change the window (default: 30 days) |
| `--project <substr>` | only projects whose directory name (under `~/.claude/projects`) contains the text |
| `--dir <path>` | another transcript directory |
| `--details [N]` | list the most recent silent failures, with their commands |
| `--json` | machine-readable counts |
| `--card <file.svg>` | an image with the totals; replaces an earlier card, but no other file unless you add `--force` |

To look at a single command, use `npx pipefail check "npm test | tail"`. It exits 1 when the
exit code would be lost.

## Stop it

```
npx pipefail hook install
```

This adds a hook to `~/.claude/settings.json` and copies pipefail to `~/.claude/pipefail/`, so the
hook does not need `npx`. Use `--project` or `--local` for a single repository, `--print` to see
the change without making it, and `npx pipefail hook uninstall` to remove it.

The settings file is written back as two-space JSON, so its formatting can change. What it held before
the latest install is kept in `settings.json.pipefail-backup`.
Install and uninstall share a `pipefail.lock` in the settings directory. If publishing a backup
fails, the command reports where it saved the previous settings and retries publication on the
next install or uninstall when the copy is in `<settings>.pipefail-backup.pending`.
The installer can overwrite a settings save made by another program in the final instant before replacement, and it can write outside the project if another program swaps directories while it runs.

- **guard** (default) blocks a command that hides the exit code of a check, and tells the agent
  what to run instead: `set -o pipefail; npm test 2>&1 | tail -20`. `grep` exits 1 when nothing
  matches and `head` stops reading early, so behind those `pipefail` would fail a passing run. The
  agent is then told to go through a file:
  `L=$(mktemp); npm test > "$L" 2>&1; rc=$?; grep FAIL < "$L"; (exit $rc)`.
- **warn** (`--mode warn`) lets the command run. If the output shows a failure, or no recognised
  result, the agent is told so.

To run a command as written, add the comment `# pipefail: ok` to it. The scan counts such runs
separately, as opted out.

If the hook itself hits an error, it prints nothing and the command runs.

## What counts as a check run

- **Package scripts and task runners**: `test`, `lint`, `typecheck`, `build` and close variants, run
  through npm, pnpm, yarn, bun, turbo, nx, lerna, make, just or deno.
- **Tests**: vitest, jest, mocha, ava, playwright, cypress, node --test, bun, deno, pytest, unittest,
  tox, nox, go, cargo, maven, gradle, dotnet, rspec, rake, rails, phpunit, mix, swift, ctest, bats.
- **Type checks**: tsc, tsgo, vue-tsc, mypy, pyright, ty, cargo check.
- **Linters**: eslint, biome, oxlint, ruff, flake8, pylint, rubocop, golangci-lint, go vet, clippy,
  cargo fmt --check, prettier --check, shellcheck, stylelint.
- **Builds**: vite, next, webpack, rollup, esbuild, cargo, go, maven, gradle, dotnet, swift.
- **Scripts** such as `scripts/test.sh` or `bin/lint`.

Wrappers such as `npx`, `uv run`, `timeout 300` and `CI=1` are looked through. A runner that is
only mentioned (`echo "npm test"`, `grep vitest`) does not count, and neither does a call that lists,
prints its configuration or keeps watching (`--listTests`, `--print-config`, `--watch`).

Each run is **seen** (the command returns its status), **printed** or **lost**. Printed means that the
command itself succeeds, but the result is there as text: `npm test; echo $?`,
`npm test | tail; echo ${PIPESTATUS[0]}` or `npm test || echo failed`. `$?` only counts right after the
check, because the next command replaces it.

## How the exit code gets lost

A pipe returns the status of its last command:

```
npm test 2>&1 | tail -20
set -o pipefail; npm test 2>&1 | tail -20     # keeps it
```

A fallback replaces the failure:

```
npm test || true
npm test || exit 1     # keeps it
```

Later commands overwrite the status:

```
npm test; git status
npm test && git status     # keeps it
```

A background job is not waited for:

```
npm test &
npm test & pid=$!; wait $pid     # keeps it
```

## What it reads and what it never sends

- It reads `*.jsonl` files under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`, or `--dir`).
- It makes no network requests and has no telemetry and no runtime dependencies.
- Command text is shown only with `--details`. The JSON, the card and the default report hold counts
  only, and the names of well-known commands that hid a status, such as `tail`. Any other command is
  reported as `other`.
- It writes files only for `--card` and `hook install` / `hook uninstall`.
- The hooks see the current command (in warn mode, its output too) and never read transcripts.

## Limits

- Shell parsing is heuristic. When in doubt, a run is not counted or not called lost.
- Not analysed: the bodies of `bash -c '...'`, `$(...)`, functions and `case` branches; a check used as
  a condition (`if npm test; then`, `! npm test`); and scripts of your own. The exception is a file
  in `scripts/`, `bin/` or `tools/` that has `test`, `lint`, `typecheck` or `build` as a word of its
  name: `scripts/generate-test-data.sh` counts as a test run.
- `set -e` is taken to protect everything after it, although a shell ignores a failure on the left of
  `&&`: `set -e; npm test && echo ok; echo done` counts as seen.
- pipefail skips commands with option settings it cannot place. This includes settings inside a group,
  subshell, function, `if` or loop, in a pipeline or background job, behind `eval` or `command`, or
  inside quotes. It also includes `set`, `setopt` and `unsetopt` with nonliteral arguments, and
  `shopt` and `emulate` commands. For `set`, pipefail accepts only the flag letters that Bash's
  `set` knows and, after each flag ending in `o`, one option name that Bash's `set -o` knows.
  That leaves out zsh spellings such as `set -o nopipefail` and `set +opipefail`, and names Bash
  would reject. A `set` with a `+` argument or an `unsetopt` must be at the start of its `&&` or
  `||` chain. A command that holds one of these words and any whitespace other than space, tab and
  newline, such as a no-break space or a carriage return, is skipped too. Checks in skipped
  commands go uncounted and the guard lets them run. A command that merely has `set` as an
  argument, such as `npm config set`, is treated the same way.
- A setting whose command name is put together with quotes, as in `s"et" +o pipefail`,
  is not recognised as a setting at all.
- A top-level `set -o pipefail` after `&&` protects a later check only within the same `&&` chain.
  A piped check in a separate statement still counts as lost, as in
  `cd app && set -o pipefail || exit 1; npm test | tail`. One after `||` protects nothing:
  `false || set -o pipefail && npm test | tail` counts as lost.
- pipefail reads `setopt` and `unsetopt` as zsh commands. In Bash they fail without changing options.
- Settings in sourced files, functions or aliases defined elsewhere, and strings assembled for `eval`
  are invisible to the analysis.
- "failed, but the command exited 0" is what the output and the command said, not what the agent
  reported. It includes runs that were meant to fail, such as running a new test before the fix.
  pipefail does not judge intent.
- Only a fixed list of output formats is understood. Everything else, including most build output,
  is reported as "no recognised result in the output".
- The scan and the guard take some things on trust when they judge whether a check's status is
  visible. A loop is read as one run, although a loop returns the status of its last iteration.
  After `||`, an `exit` with an argument pipefail cannot read, such as `exit "$rc"`, and an `echo`
  with any text count as passing the failure on. A reference to `$?` right after a check counts as
  printing or handling its exit code, as in `npm test; : "$?"` and
  `npm test; if [ $? -eq 0 ]; then echo OK; fi`. An `EXIT` trap that replaces the status, an `exec`
  that never returns to the rest of the command, and a `wait` that is never reached go unnoticed.
  In these cases a run can count as seen or printed, and the guard can let through a command that
  still exits 0.
- The guard suggests a rewrite only for simple commands with literal arguments: recognised checks
  piped through known filters, joined by `&&` with each other or with known programs and programs
  given by path. Only `cd`, `echo` and `pwd` can come before that chain, separated by `;` or a
  newline. When it blocks any other command, such as one with a loop, a group, `||`, `&`, a variable,
  `$(...)`, an unquoted glob, `sort -c` or a filter it does not know, it gives advice in words instead.
- A suggested rewrite makes the command fail when a check fails. Other things can still differ from
  what you meant. A filter used as a condition loses its say: for
  `npm test | grep -q passed && echo ok`, the rewrite runs `echo ok` whenever `npm test` exits 0.
  If a filter itself fails, as `tee` does with a path it cannot write, the command exits with the
  filter's code, not the check's. A `cd` before `;` can still fail unnoticed, as it does in the
  original command. A child shell given by path, such as `/bin/bash -c '...'`, is not looked into,
  and `set -o pipefail` does not reach a check piped inside it.
- pipefail recognises background notices with specific wording only at the start of the first or last
  non-blank line of a tool result.
- A command that the harness ran in the background leaves no output in the transcript, or only what
  it printed before a timeout moved it there. If such a command prints the exit code, pipefail takes
  that on trust and counts the run as printed. A failure summary in the partial output counts as
  "failed, but the command exited 0", although the final exit code is not known yet.
- A check that the harness itself runs in the background (`run_in_background`) counts as seen once
  the harness answers with the job ID. pipefail does not check that the agent read the result.
- When a session is resumed while a command is still running, the result lands in the new file and
  the run is counted as having no result.
- Whether the agent "said the checks passed" is matched on English and Japanese phrases. A claim that
  is followed by another run of the same kind of check is not counted.
- The scan does not analyse commands over 65,536 characters; the report says how many. The hooks let commands
  over 16,384 characters run. Both limits count UTF-16 code units, so an emoji counts as two.
- `hook uninstall` checks `PreToolUse` and `PostToolUse` hook commands for the scope's vendored
  `pipefail/dist/cli.js` path. For `--project` and `--local`, it also checks for
  `$CLAUDE_PROJECT_DIR/.claude/pipefail/dist/cli.js`. After normalising path separators, it removes a
  hook if the first occurrence of either path has a string boundary, whitespace or a quote on each
  side. This includes hooks written by hand and commands like `echo "use <path> here"`. A command
  like `node <path>;` stays because the semicolon touches the path.
- `--project` and `--local` share one vendored copy. `hook uninstall` for one of them keeps the copy
  only while the other settings file contains the text
  `$CLAUDE_PROJECT_DIR/.claude/pipefail/dist/cli.js`. A hook written by hand that names the copy by
  its absolute path does not keep it, and is left pointing at a deleted file.
- `hook uninstall --project` leaves an empty `.claude` directory when the project had none.
- The installer refuses settings symlink chains with more than 32 links.
- If `CLAUDE_CONFIG_DIR` points to a project's `.claude` directory, a global `hook uninstall` deletes
  the vendored copy used by that project's `--local` install.
- Windows is untested.
- Claude Code only, for now.

## Development

```
npm ci
npm run typecheck
npm test
npm run build
node dist/cli.js demo
```

Running the tests needs Node 22.12 or later. See [AGENTS.md](AGENTS.md) for the ground rules.

## Related

[evigate](https://github.com/shiki-yusuke/evigate) checks the other end of the same problem. After a session, it compares what the agent reported ("all tests pass") with what the transcript shows actually ran. pipefail keeps the exit code from being lost; evigate reads the record that exit code leaves.

## License

MIT
