import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { onTestFinished } from "vitest";
import { type Io, main } from "../src/main.js";

export const REPO = resolve(import.meta.dirname, "..");

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pipefail-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function write(path: string, text: string, ageDays = 0): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const when = new Date(Date.now() - ageDays * 86_400_000);
  utimesSync(path, when, when);
  return path;
}

let nextId = 0;
export const newId = (): string => `toolu_test_${++nextId}`;

const line = (role: "assistant" | "user", content: unknown): string =>
  JSON.stringify({ type: role, cwd: "/work/app", timestamp: "2026-12-30T10:00:00.000Z", message: { role, content } });

export const say = (text: string): string => line("assistant", [{ type: "text", text }]);
export const call = (id: string, command: string, extra: Record<string, unknown> = {}): string =>
  line("assistant", [{ type: "tool_use", id, name: "Bash", input: { command, ...extra } }]);
export const result = (id: string, content: unknown, isError = false): string =>
  line("user", [{ type: "tool_result", tool_use_id: id, is_error: isError, content }]);
/** A command together with its result. */
export const run = (command: string, output: string, isError = false): string => {
  const id = newId();
  return `${call(id, command)}\n${result(id, output, isError)}`;
};
export const transcript = (...lines: string[]): string => `${lines.join("\n")}\n`;

export interface CliRun {
  code: number;
  out: string;
  err: string;
}

/** Run the CLI in-process with an isolated home and working directory. */
export async function cli(argv: string[], options: Partial<Io> & { input?: string } = {}): Promise<CliRun> {
  let out = "";
  let err = "";
  const isolated = join(tmpdir(), "pipefail-test-no-such-home");
  const { input = "", ...io } = options;
  const code = await main(argv, {
    out: (t) => void (out += t),
    err: (t) => void (err += t),
    stdin: async () => input,
    isTty: false,
    env: {},
    home: isolated,
    cwd: isolated,
    distDir: join(REPO, "src"),
    ...io,
  });
  return { code, out, err };
}
