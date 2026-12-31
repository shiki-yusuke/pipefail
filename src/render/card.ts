import type { ScanResult } from "../scan.js";
import { number, percent, windowLabel } from "./format.js";

const escapeXml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** Whether a file is a card written by this tool, and so may be replaced. */
export function isCard(text: string): boolean {
  return text.startsWith("<svg") && text.includes("<title>pipefail: ");
}

/** A shareable 1200x630 image: aggregates only, no external resources. */
export function renderCard(result: ScanResult): string {
  const { total, lost } = result.check_runs;
  const text = (x: number, y: number, size: number, fill: string, content: string, extra = ""): string =>
    `  <text x="${x}" y="${y}" font-size="${size}" fill="${fill}"${extra}>${escapeXml(content)}</text>`;
  const figure = (x: number, value: number, label: string, fill: string): string[] => [
    text(x, 468, 54, fill, number(value), ' font-weight="700"'),
    text(x, 504, 23, "#8b949e", label),
  ];
  const width = Math.round((lost.total / Math.max(total, 1)) * 1056);
  return `${[
    // The namespace is an identifier required for standalone SVG; nothing is loaded from it.
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" font-family="${FONT}">`,
    `  <title>${escapeXml(`pipefail: ${percent(lost.total, total)} of check runs lost their exit code`)}</title>`,
    '  <rect width="1200" height="630" fill="#0d1117"/>',
    text(68, 250, 210, "#ff7b72", percent(lost.total, total), ' font-weight="800" letter-spacing="-6"'),
    text(72, 322, 34, "#e6edf3", "of my coding agent's test, lint and build runs lost their exit code", ' font-weight="600"'),
    '  <rect x="72" y="358" width="1056" height="12" rx="6" fill="#21262d"/>',
    `  <rect x="72" y="358" width="${width}" height="12" rx="6" fill="#ff7b72"/>`,
    ...figure(72, total, "check runs", "#e6edf3"),
    ...figure(400, lost.total, "exit codes lost", "#e6edf3"),
    ...figure(728, lost.silent_failures, "failed, but the command exited 0", "#ffa657"),
    '  <rect x="72" y="540" width="1056" height="1" fill="#30363d"/>',
    text(72, 586, 26, "#7ee787", "npx pipefail", ` font-family="${MONO}"`),
    text(600, 586, 22, "#8b949e", windowLabel(result.window), ' text-anchor="middle"'),
    text(1128, 586, 22, "#8b949e", "github.com/shiki-yusuke/pipefail", ' text-anchor="end"'),
    "</svg>",
  ].join("\n")}\n`;
}
