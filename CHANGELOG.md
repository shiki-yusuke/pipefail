# Changelog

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
