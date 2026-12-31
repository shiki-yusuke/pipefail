import { createReadStream } from "node:fs";

export type TranscriptEvent =
  | { type: "shell"; id: string; command: string; background?: true; timestamp?: string; cwd?: string }
  | { type: "result"; id: string; isError: boolean; text: string }
  | { type: "text"; text: string };

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (isObject(b) && b.type === "text" ? (str(b.text) ?? "") : "")).join("\n");
}

/**
 * The events in one transcript line. Undefined when the line is not JSON or an
 * assistant/user record does not have the expected shape. Other record types
 * (summaries, snapshots, ...) are well-formed but carry nothing to count.
 */
export function parseLine(line: string): TranscriptEvent[] | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(record) || typeof record.type !== "string") return undefined;
  const role = record.type;
  if (role !== "assistant" && role !== "user") return [];
  const content = isObject(record.message) ? record.message.content : undefined;
  if (typeof content === "string") return role === "assistant" ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return undefined;

  const events: TranscriptEvent[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (role === "assistant" && block.type === "text" && typeof block.text === "string") {
      events.push({ type: "text", text: block.text });
    } else if (role === "assistant" && block.type === "tool_use" && block.name === "Bash") {
      const command = isObject(block.input) ? str(block.input.command) : undefined;
      if (typeof block.id !== "string" || command === undefined) continue;
      const timestamp = str(record.timestamp);
      const cwd = str(record.cwd);
      const background = isObject(block.input) && block.input.run_in_background === true;
      events.push({
        type: "shell",
        id: block.id,
        command,
        ...(background && { background }),
        ...(timestamp && { timestamp }),
        ...(cwd && { cwd }),
      });
    } else if (role === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
      events.push({
        type: "result",
        id: block.tool_use_id,
        isError: block.is_error === true,
        text: resultText(block.content),
      });
    }
  }
  return events;
}

/**
 * Lines of a file, streamed. `readline` is not used because it also breaks lines at
 * U+2028 and U+2029, which are legal inside JSON strings.
 */
export async function* readLines(path: string): AsyncGenerator<string> {
  let parts: string[] = [];
  for await (const chunk of createReadStream(path, { encoding: "utf8" }) as AsyncIterable<string>) {
    let from = 0;
    for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", from)) {
      parts.push(chunk.slice(from, nl));
      yield parts.join("");
      parts = [];
      from = nl + 1;
    }
    if (from < chunk.length) parts.push(chunk.slice(from));
  }
  if (parts.length > 0) yield parts.join("");
}
