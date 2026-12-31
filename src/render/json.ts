import type { ScanResult } from "../scan.js";
import { VERSION } from "../version.js";
import { oneLine } from "./format.js";

/** Counts only, unless `details` asks for the most recent silent failures. */
export function renderJson(result: ScanResult, details?: number): string {
  const byMask = Object.entries(result.check_runs.lost.by_mask).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const report = {
    schema: "pipefail.scan/v1",
    version: VERSION,
    window: result.window,
    transcripts: result.transcripts,
    sessions: result.sessions,
    skipped_files: result.skipped_files,
    skipped_lines: result.skipped_lines,
    shell_commands: result.shell_commands,
    skipped_commands: result.skipped_commands,
    check_runs: {
      ...result.check_runs,
      lost: { ...result.check_runs.lost, by_mask: Object.fromEntries(byMask) },
    },
    ...(details === undefined
      ? {}
      : { details: result.silentFailures.slice(0, details).map((f) => ({ ...f, command: oneLine(f.command, 120) })) }),
  };
  return `${JSON.stringify(report, null, 2)}\n`;
}
