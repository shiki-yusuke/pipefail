import { judgeRuns } from "../output/parse.js";
import { analyzeCommand, isLost } from "../shell/analyze.js";
import { suggestFix } from "../shell/fix.js";
import { MAX_HOOK_COMMAND, advice, hiddenBy, segmentLabel } from "./explain.js";

/** Warn mode: the text to print for one hook event, or "" when there is nothing to say. */
export function postToolUse(input: string): string {
  try {
    const event = JSON.parse(input);
    const command: unknown = event?.tool_input?.command;
    const response = event?.tool_response;
    if (event?.tool_name !== "Bash" || typeof command !== "string") return "";
    if (command.length > MAX_HOOK_COMMAND) return "";
    if (typeof response !== "object" || response === null) return "";
    const stream = (value: unknown): string => (typeof value === "string" ? value : "");
    const runs = analyzeCommand(command);
    const verdicts = judgeRuns(runs, `${stream(response.stdout)}\n${stream(response.stderr)}`);
    const messages: string[] = [];
    runs.forEach((run, i) => {
      const { verdict, summary } = verdicts[i]!;
      if (!isLost(run) || verdict === "pass") return;
      if (verdict === "fail") {
        messages.push(
          `pipefail: the exit code of ${segmentLabel(run)} was hidden by ${hiddenBy(run.mask!)}, ` +
            `and its output shows a failure (${summary}). Treat this run as FAILED.`,
        );
        return;
      }
      const fix = suggestFix(command, runs);
      messages.push(
        `pipefail: this command hides the exit code of ${segmentLabel(run)}, and no recognised result was found in the output. ` +
          (fix === undefined ? advice(run.mask!) : `Re-run it as: ${fix}`),
      );
    });
    if (messages.length === 0) return "";
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: messages.join("\n") },
    });
  } catch {
    return ""; // fail open
  }
}
