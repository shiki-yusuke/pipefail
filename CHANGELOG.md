# Changelog

## Unreleased

- Hook installation and removal refuse settings links that resolve inside the directory holding the
  vendored copy, including links from either of the shared project and local settings files.
- Shell analysis reads combined `set` flags and follows option changes through function calls and
  conditional branches when determining whether a pipeline preserves a check's exit code.

## 0.1.0

First release.

- `pipefail`: scan local Claude Code transcripts and count test, typecheck, lint and build runs
  whose exit code was seen, only printed, or lost, and runs marked `# pipefail: ok`. Reports what
  the output said in the lost cases, and how often the agent then said the checks passed.
- `--json`, `--details` and `--card` output.
- `pipefail check "<command>"`: analyse a single command.
- `pipefail hook install`: a Claude Code hook that blocks such commands (`guard`) or points out
  their real result (`warn`).
- `pipefail demo`: the report on bundled synthetic transcripts.
- Hook installation keeps the previous backup if writing its replacement fails. Installation and
  removal stop when they find a broken settings link or detect an edit made while they run.
- Shell analysis credits `set -o pipefail` only when it is guaranteed to apply to the shell running
  the pipeline. Settings inside subshells, function definitions and branches no longer imply
  protection for an outer pipeline.
