import { analyzeCommand, isLost } from "../shell/analyze.js";
import { suggestFix } from "../shell/fix.js";
import { MAX_HOOK_COMMAND, advice, hiddenBy, segmentLabel } from "./explain.js";

/** Guard mode: the text to print for one hook event, or "" to let the command run. */
export function preToolUse(input: string): string {
  try {
    const event = JSON.parse(input);
    const command: unknown = event?.tool_input?.command;
    if (event?.tool_name !== "Bash" || typeof command !== "string") return "";
    if (command.length > MAX_HOOK_COMMAND) return "";
    const runs = analyzeCommand(command);
    const run = runs.find(isLost);
    if (!run?.mask) return "";
    const fix = suggestFix(command, runs);
    const reason =
      `pipefail: the exit code of ${segmentLabel(run)} is hidden by ${hiddenBy(run.mask)}, ` +
      "so a failing run would be reported as success." +
      (fix === undefined ? ` ${advice(run.mask)}` : ` Run this instead:\n${fix}`) +
      '\n(Append "# pipefail: ok" to the command to run it as written.)';
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });
  } catch {
    return ""; // fail open
  }
}
