# AGENTS.md

`pipefail` is a small TypeScript CLI: it finds check runs whose exit code was lost in coding
agent transcripts, and installs a Claude Code hook that prevents it.

- The published code supports Node 20 and later. Developing needs Node 22.12 or later (vitest 5).
- Commands: `npm run typecheck`, `npm test`, `npm run build`.
- No runtime dependencies. Source files import only `node:` builtins and local modules, and
  nothing under `src/` opens a connection or starts a process. `test/package.test.ts` checks this.
- Tests never read real transcripts or touch `~/.claude`. Use the temp directory helpers in
  `test/helpers.ts` and synthetic data.
- When a heuristic is unsure, under-count: prefer "not a check run", "not masked" and `unknown`.
- Hooks fail open: on any error they print nothing and exit 0.
- `fixtures/demo` is part of the package. The demo output is pinned in `test/cli.test.ts` and
  must match the block in `README.md`.
- Everything user-facing is in English.

## Where things are

- `src/shell/`: command text -> segments -> tree -> check runs and what masks them
- `src/output/parse.ts`: test, typecheck, lint and build summaries -> pass, fail or unknown
- `src/claims.ts`: does a sentence claim that a check passed (English and Japanese)
- `src/transcript/`, `src/scan.ts`: reading transcripts and counting
- `src/render/`: terminal report, JSON, SVG card
- `src/hook/`: the two hooks and their installer
