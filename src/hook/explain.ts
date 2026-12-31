import { oneLine } from "../render/format.js";
import type { CheckRun, Mask } from "../shell/analyze.js";

/** A hook gives up on longer commands, so that it always answers within its timeout. */
export const MAX_HOOK_COMMAND = 16_384;

/** The words after "is hidden by": `| tail`, `|| true`, ... */
export function hiddenBy(mask: Mask): string {
  switch (mask.type) {
    case "pipe":
      return `\`| ${mask.by}\``;
    case "or":
      return `\`|| ${mask.by}\``;
    case "background":
      return "running it in the background (`&`)";
    case "sequence":
      return mask.by === "assignment" ? "the commands that run after it" : `the commands that run after it (\`${mask.by}\`)`;
  }
}

/** What to do when no safe one-line rewrite exists. */
export function advice(mask: Mask): string {
  switch (mask.type) {
    case "pipe":
      return "Write the output to a file (`> check.log 2>&1`) and inspect the file in a separate command afterwards.";
    case "or":
      return "Drop the `||` fallback, or run the check on its own.";
    case "sequence":
      return "Run the check as its own command, or chain what follows with `&&`.";
    case "background":
      return "Run the check in the foreground.";
  }
}

export const segmentLabel = (run: CheckRun): string => `\`${oneLine(run.segment, 200)}\``;
