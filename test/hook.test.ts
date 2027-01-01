import * as fs from "node:fs";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { installHook, isOurs } from "../src/hook/install.js";
import { cli, tempDir, write } from "./helpers.js";

vi.mock("node:fs", { spy: true });

const pre = async (command: unknown, tool = "Bash") =>
  cli(["hook", "pre-tool-use"], { input: JSON.stringify({ tool_name: tool, tool_input: { command } }) });

describe("pre-tool-use", () => {
  test("denies with a rewrite, in the exact shape", async () => {
    const { code, out } = await pre("npx vitest run | tail -3");
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "pipefail: the exit code of `npx vitest run` is hidden by `| tail`, so a failing run would be reported as success." +
          " Run this instead:\nset -o pipefail; npx vitest run | tail -3" +
          '\n(Append "# pipefail: ok" to the command to run it as written.)',
      },
    });
  });

  test("accepts its own suggestion and the opt-out marker", async () => {
    expect((await pre("set -o pipefail; npx vitest run | tail -3")).out).toBe("");
    expect((await pre("npx vitest run | tail -3 # pipefail: ok")).out).toBe("");
  });

  test.each([
    'eval "set -o pipefail"; npm test | tail',
    "(set -o pipefail); npm test | tail",
    "set -e | cat; npm test | tail",
  ])("lets commands with doubtful options through: %s", async (command) => {
    expect(await pre(command)).toEqual({ code: 0, out: "", err: "" });
  });

  test("still denies a pipe after a plain pipefail reset", async () => {
    const { code, out } = await pre("set +o pipefail; npm test | tail");
    expect(code).toBe(0);
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test.each([
    ["npm test | head -5; git status", "Write the output to a file"],
    ["npm test || true", "Drop the `||` fallback"],
    ["npm test; git status", "Run the check as its own command"],
    ["npm test &", "Run the check in the foreground"],
  ])("explains in words: %s", async (command, advice) => {
    const reason = JSON.parse((await pre(command)).out).hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain(advice);
    expect(reason).not.toContain("Run this instead");
  });

  test("a filter that can fail or stop early goes through a file", async () => {
    const reason = JSON.parse((await pre("npm test | head -5")).out).hookSpecificOutput.permissionDecisionReason;
    const fix = 'L=$(mktemp); npm test > "$L" 2>&1; rc=$?; head -5 < "$L"; (exit $rc)';
    expect(reason).toContain(`Run this instead:\n${fix}\n`);
    expect((await pre(fix)).out).toBe("");
  });

  test("denies without a rewrite when joining lines makes options doubtful", async () => {
    const { code, out } = await pre("[[ -n s\\\net ]]; npm test | head -1");
    expect(code).toBe(0);
    const decision = JSON.parse(out).hookSpecificOutput;
    expect(decision.permissionDecision).toBe("deny");
    expect(decision.permissionDecisionReason).toContain("Write the output to a file");
    expect(decision.permissionDecisionReason).not.toContain("Run this instead");
  });

  test("gives up on a very long command", async () => {
    const padded = (length: number) => "npm test | tail -3 ".padEnd(length, "x");
    expect((await pre(padded(16_384))).out).not.toBe("");
    expect(await pre(padded(16_385))).toEqual({ code: 0, out: "", err: "" });
  });

  test.each([
    "npm test", "npm test; echo $?", "ls | tail", "", 42, null,
    'npm test 2>&1 | tail -5; echo "exit=${PIPESTATUS[0]}"', "npm test || echo failed", "npm test & pid=$!; wait $pid",
  ])("silent: %j", async (command) => {
    expect(await pre(command)).toEqual({ code: 0, out: "", err: "" });
  });

  test("fails open", async () => {
    expect(await pre("npm test | tail", "Read")).toEqual({ code: 0, out: "", err: "" });
    for (const input of ["", "garbage", "null", "[]", '{"tool_name":"Bash"}']) {
      expect(await cli(["hook", "pre-tool-use"], { input })).toEqual({ code: 0, out: "", err: "" });
      expect(await cli(["hook", "post-tool-use"], { input })).toEqual({ code: 0, out: "", err: "" });
    }
    const stdin = () => Promise.reject(new Error("closed"));
    expect(await cli(["hook", "pre-tool-use"], { stdin })).toEqual({ code: 0, out: "", err: "" });
  });
});

describe("post-tool-use", () => {
  const post = async (command: string, stdout: string, stderr = "") => {
    const input = JSON.stringify({ tool_name: "Bash", tool_input: { command }, tool_response: { stdout, stderr } });
    const { code, out } = await cli(["hook", "post-tool-use"], { input });
    expect(code).toBe(0);
    if (out === "") return "";
    const parsed = JSON.parse(out).hookSpecificOutput;
    expect(Object.keys(parsed)).toEqual(["hookEventName", "additionalContext"]);
    expect(parsed.hookEventName).toBe("PostToolUse");
    return parsed.additionalContext as string;
  };

  test("a failure in the output", async () => {
    expect(await post("npm test | tail -5", "      Tests  1 failed | 4 passed (5)")).toBe(
      "pipefail: the exit code of `npm test` was hidden by `| tail`, and its output shows a failure " +
        "(vitest: 1 failed, 4 passed). Treat this run as FAILED.",
    );
  });
  test("no result in the output", async () => {
    expect(await post("npm test | tail -5", "", "")).toBe(
      "pipefail: this command hides the exit code of `npm test`, and no recognised result was found in the output. " +
        "Re-run it as: set -o pipefail; npm test | tail -5",
    );
    expect(await post("npm test || true", "")).toBe(
      "pipefail: this command hides the exit code of `npm test`, and no recognised result was found in the output. " +
        "Drop the `||` fallback, or run the check on its own.",
    );
  });
  test("stderr counts too", async () => {
    expect(await post("python -m unittest | cat", "", "Ran 3 tests in 0.1s\n\nFAILED (failures=1)")).toContain("FAILED.");
  });
  test("silent on a failure when the command has doubtful options", async () => {
    expect(await post("command set -o pipefail; npm test | tail", "      Tests  1 failed | 4 passed (5)")).toBe("");
  });
  test("silent when the output passed or the exit code was visible", async () => {
    expect(await post("npm test | tail -5", "      Tests  5 passed (5)")).toBe("");
    expect(await post("npm test", "")).toBe("");
    expect(await post("npm test; echo $?", "1")).toBe("");
  });
});

describe("install", () => {
  function setup() {
    const base = tempDir();
    const distDir = join(base, "pkg", "dist");
    write(join(distDir, "cli.js"), "// cli\n");
    write(join(distDir, "shell/split.js"), "// split\n");
    const home = join(base, "home");
    const cwd = join(base, "work");
    mkdirSync(home);
    mkdirSync(cwd);
    const hook = (...argv: string[]) => cli(["hook", ...argv], { home, cwd, distDir });
    return { home, cwd, distDir, hook, base };
  }
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

  test("global, into an empty home", async () => {
    const { home, hook } = setup();
    const { code, out } = await hook("install");
    expect(code).toBe(0);
    expect(out).toContain("Undo: npx pipefail hook uninstall\n");
    const dir = join(home, ".claude");
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe(
      `${JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: `node "${dir}/pipefail/dist/cli.js" hook pre-tool-use`, timeout: 5 }],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );
    expect(read(join(dir, "pipefail/package.json"))).toEqual({ name: "pipefail-vendored", version: "0.1.0", type: "module" });
    expect(existsSync(join(dir, "pipefail/dist/shell/split.js"))).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["pipefail", "settings.json"]);
  });

  test("honours CLAUDE_CONFIG_DIR", async () => {
    const { base, home, cwd, distDir } = setup();
    const config = join(base, "config");
    await cli(["hook", "install"], { home, cwd, distDir, env: { CLAUDE_CONFIG_DIR: config } });
    expect(existsSync(join(config, "settings.json"))).toBe(true);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  test.each([
    ["--project", "settings.json"],
    ["--local", "settings.local.json"],
  ])("%s writes %s with a portable command", async (flag, name) => {
    const { home, cwd, hook } = setup();
    expect((await hook("install", flag, "--mode", "warn")).code).toBe(0);
    expect(read(join(cwd, ".claude", name)).hooks.PostToolUse[0].hooks[0].command).toBe(
      'node "$CLAUDE_PROJECT_DIR/.claude/pipefail/dist/cli.js" hook post-tool-use',
    );
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  const existing = {
    model: "opus",
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] },
        { matcher: "Edit", hooks: [{ type: "command", command: "fmt" }] },
      ],
      Stop: [{ hooks: [{ type: "command", command: "bell" }] }],
    },
  };

  test("keeps everything else, is idempotent, backs up once, and uninstalls cleanly", async () => {
    const { home, hook } = setup();
    const path = join(home, ".claude/settings.json");
    const original = JSON.stringify(existing);
    write(path, original);
    await hook("install");
    const first = readFileSync(path, "utf8");
    expect(read(path)).toMatchObject({ model: "opus", hooks: { Stop: existing.hooks.Stop } });
    expect(read(path).hooks.PreToolUse).toHaveLength(3);
    await hook("install");
    expect(readFileSync(path, "utf8")).toBe(first);
    expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe(original);

    await hook("install", "--mode", "warn");
    expect(read(path).hooks.PreToolUse).toEqual(existing.hooks.PreToolUse);
    expect(read(path).hooks.PostToolUse).toHaveLength(1);

    expect((await hook("uninstall")).code).toBe(0);
    expect(read(path)).toEqual(existing);
    expect(existsSync(join(home, ".claude/pipefail"))).toBe(false);
    expect((await hook("uninstall")).out).toContain("Nothing to remove");
  });

  test("keeps a foreign hook that shares an entry with ours", async () => {
    const { home, hook } = setup();
    const path = join(home, ".claude/settings.json");
    const ours = `node "${home}/.claude/pipefail/dist/cli.js" hook pre-tool-use`;
    const shared = [{ type: "command", command: "mine" }, { type: "command", command: ours }];
    write(path, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: shared }] } }));
    await hook("uninstall");
    expect(read(path)).toEqual({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [shared[0]] }] } });
  });

  test("leaves hooks that run another pipefail alone", async () => {
    const { home, hook } = setup();
    const path = join(home, ".claude/settings.json");
    const foreign = [
      'node "/home/dev/src/pipefail/dist/cli.js" hook pre-tool-use',
      `node "${home}/.claude/not-pipefail/dist/cli.js" hook pre-tool-use`,
      `node "${home}/.claude/pipefail/dist/cli.js-dir/x.js"`,
      `node "/mnt${home}/.claude/pipefail/dist/cli.js"`,
    ].map((command) => ({ matcher: "Bash", hooks: [{ type: "command", command }] }));
    write(path, JSON.stringify({ hooks: { PreToolUse: foreign } }));
    await hook("install");
    expect(read(path).hooks.PreToolUse).toHaveLength(5);
    await hook("uninstall");
    expect(read(path)).toEqual({ hooks: { PreToolUse: foreign } });
  });

  test("recognises its own hook with Windows separators", () => {
    const vendored = "C:\\Users\\me\\.claude\\pipefail";
    const command = 'node "C:\\\\Users\\\\me\\\\.claude\\\\pipefail\\\\dist\\\\cli.js" hook pre-tool-use';
    expect(isOurs({ command }, "global", vendored)).toBe(true);
    expect(isOurs({ command: command.replace("me", "you") }, "global", vendored)).toBe(false);
  });

  test("the backup holds what the latest install replaced", async () => {
    const { home, hook } = setup();
    const path = join(home, ".claude/settings.json");
    write(path, '{"model":"opus"}');
    await hook("install");
    await hook("uninstall");
    const edited = '{ "model": "sonnet" }';
    writeFileSync(path, edited);
    expect((await hook("install")).out).toContain(`Settings before this change: ${path}.pipefail-backup`);
    expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe(edited);
  });

  test("project and local operations share the lock while settings and backup are published", async () => {
    const { cwd, home, distDir, hook } = setup();
    const dir = join(cwd, ".claude");
    const path = write(join(dir, "settings.json"), '{"model":"opus"}');
    const lock = join(dir, "pipefail.lock");
    const lockDirectory = fs.realpathSync(dir);
    const { renameSync: renameActual } = await vi.importActual<typeof fs>("node:fs");
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renameActual(from, to);
      if (to !== join(lockDirectory, "settings.json")) return;
      expect(existsSync(lock)).toBe(true);
      const other = installHook("local", "warn", { cwd, home, distDir, env: {}, version: "0.1.0" });
      expect(other.code).toBe(1);
      expect(other.message).toContain(lock);
      expect(existsSync(lock)).toBe(true);
    });
    try {
      expect((await hook("install", "--project")).code).toBe(0);
    } finally {
      rename.mockRestore();
    }
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(join(dir, "settings.local.json"))).toBe(false);
    expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe('{"model":"opus"}');
  });

  test("a stale lock blocks install and uninstall and reports how to clear it", async () => {
    const { cwd, hook } = setup();
    const dir = join(cwd, ".claude");
    const lock = write(join(dir, "pipefail.lock"), "keep");
    for (const [action, flag] of [["install", "--local"], ["uninstall", "--project"]] as const) {
      const { code, err } = await hook(action, flag);
      expect(code).toBe(1);
      expect(err).toContain(lock);
      expect(err).toContain("If no other hook install or uninstall is running, remove this file");
    }
    expect(readdirSync(dir)).toEqual(["pipefail.lock"]);
    expect(readFileSync(lock, "utf8")).toBe("keep");
  });

  test.each(["install", "uninstall"])("%s recovers the pending backup before changing settings", async (action) => {
    const { home, hook } = setup();
    const dir = join(home, ".claude");
    const original = '{"model":"opus"}';
    const path = write(join(dir, "settings.json"), original);
    const backup = `${path}.pipefail-backup`;
    const pending = `${backup}.pending`;
    mkdirSync(backup);
    const failed = await hook("install");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain(pending);
    expect(readFileSync(pending, "utf8")).toBe(original);
    const installed = readFileSync(path, "utf8");
    expect(read(path).hooks.PreToolUse).toHaveLength(1);

    const entries = ["pipefail", "settings.json", "settings.json.pipefail-backup", "settings.json.pipefail-backup.pending"];
    expect(readdirSync(dir).sort()).toEqual(entries);
    const blocked = await hook(action);
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain(pending);
    expect(readFileSync(path, "utf8")).toBe(installed);
    expect(readFileSync(pending, "utf8")).toBe(original);
    expect(readdirSync(dir).sort()).toEqual(entries);

    fs.rmdirSync(backup);
    expect((await hook(action)).code).toBe(0);
    expect(existsSync(pending)).toBe(false);
    expect(readFileSync(backup, "utf8")).toBe(original);
    expect(read(path).hooks?.PreToolUse?.length ?? 0).toBe(action === "install" ? 1 : 0);
    expect(existsSync(join(dir, "pipefail.lock"))).toBe(false);
  });

  test("reports the staged copy when neither backup name can be published", async () => {
    const { home, hook } = setup();
    const dir = join(home, ".claude");
    const original = '{"model":"opus"}';
    const path = write(join(dir, "settings.json"), original);
    const backup = `${path}.pipefail-backup`;
    mkdirSync(backup);
    const pending = `${backup}.pending`;
    const { renameSync: renameActual } = await vi.importActual<typeof fs>("node:fs");
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith(".pipefail-backup.pending")) throw new Error("Pending rename failed");
      renameActual(from, to);
    });
    try {
      const { code, err } = await hook("install");
      expect(code).toBe(1);
      const temporary = readdirSync(dir).filter((entry) => /^\.pipefail-.*\.tmp$/.test(entry));
      expect(temporary).toHaveLength(1);
      const recovery = join(fs.realpathSync(dir), temporary[0]!);
      expect(err).toContain(recovery);
      expect(readFileSync(recovery, "utf8")).toBe(original);
      expect(existsSync(pending)).toBe(false);
      expect(existsSync(join(dir, "pipefail.lock"))).toBe(false);
    } finally {
      rename.mockRestore();
    }
  });

  test("a failed backup write leaves the old backup and settings intact", async () => {
    const { home, hook } = setup();
    const path = write(join(home, ".claude/settings.json"), '{"model":"opus"}');
    await hook("install");
    const settings = readFileSync(path, "utf8");
    const { writeFileSync: writeActual } = await vi.importActual<typeof fs>("node:fs");
    const writer = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (typeof file === "number" && Buffer.isBuffer(data)) {
        writeActual(file, data.subarray(0, 3));
        throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
      }
      writeActual(file, data, options);
    });
    try {
      const { code, err } = await hook("install", "--mode", "warn");
      expect(code).toBe(1);
      expect(err).toContain("Disk full");
      expect(readFileSync(path, "utf8")).toBe(settings);
      expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe('{"model":"opus"}');
      expect(readdirSync(join(home, ".claude")).sort()).toEqual(["pipefail", "settings.json", "settings.json.pipefail-backup"]);
    } finally {
      writer.mockRestore();
    }
  });

  test("a failed settings rename leaves the old backup intact and removes staged files", async () => {
    const { home, hook } = setup();
    const dir = join(home, ".claude");
    const path = write(join(dir, "settings.json"), '{"model":"opus"}');
    const backup = write(`${path}.pipefail-backup`, '{"model":"sonnet"}');
    const target = fs.realpathSync(path);
    const entries = ["pipefail", "settings.json", "settings.json.pipefail-backup"];
    const { renameSync: renameActual } = await vi.importActual<typeof fs>("node:fs");
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === target) throw Object.assign(new Error("Settings rename failed"), { code: "EACCES" });
      renameActual(from, to);
    });
    try {
      const { code, err } = await hook("install");
      expect(code).toBe(1);
      expect(err).toContain("Settings rename failed");
      expect(readFileSync(path, "utf8")).toBe('{"model":"opus"}');
      expect(readFileSync(backup, "utf8")).toBe('{"model":"sonnet"}');
      expect(readdirSync(dir).sort()).toEqual(entries);
    } finally {
      rename.mockRestore();
    }
    expect((await hook("install")).code).toBe(0);
    expect(read(path).hooks.PreToolUse).toHaveLength(1);
    expect(readFileSync(backup, "utf8")).toBe('{"model":"opus"}');
    expect(readdirSync(dir).sort()).toEqual(entries);
  });

  test("an existing vendor staging name belongs to the user", async () => {
    const { cwd, hook } = setup();
    const path = write(join(cwd, ".claude/pipefail.new/notes.md"), "keep");
    expect((await hook("install", "--project")).code).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("keep");
    expect(readdirSync(join(cwd, ".claude")).sort()).toEqual(["pipefail", "pipefail.new", "settings.json"]);
  });

  test("a failed vendor publication restores the installed copy", async () => {
    const { cwd, distDir, hook } = setup();
    const dir = join(cwd, ".claude");
    const path = write(join(dir, "settings.json"), '{"model":"opus"}');
    expect((await hook("install", "--project")).code).toBe(0);
    const settings = readFileSync(path, "utf8");
    const backup = readFileSync(`${path}.pipefail-backup`, "utf8");
    write(join(distDir, "cli.js"), "// replacement\n");
    const { renameSync: renameActual } = await vi.importActual<typeof fs>("node:fs");
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).includes("pipefail.new-") && to === join(dir, "pipefail")) {
        expect(existsSync(join(dir, "pipefail"))).toBe(false);
        expect(readdirSync(dir).filter((entry) => entry.startsWith("pipefail.old-"))).toHaveLength(1);
        throw new Error("Vendor publication failed");
      }
      renameActual(from, to);
    });
    try {
      const { code, err } = await hook("install", "--project", "--mode", "warn");
      expect(code).toBe(1);
      expect(err).toContain("Vendor publication failed");
      expect(readFileSync(path, "utf8")).toBe(settings);
      expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe(backup);
      expect(readFileSync(join(dir, "pipefail/dist/cli.js"), "utf8")).toBe("// cli\n");
      expect(readdirSync(dir).sort()).toEqual(["pipefail", "settings.json", "settings.json.pipefail-backup"]);
    } finally {
      rename.mockRestore();
    }
  });

  test.skipIf(process.platform === "win32")("install detects a mode change during vendor publication", async () => {
    const { home, hook } = setup();
    const dir = join(home, ".claude");
    const original = '{"model":"opus"}';
    const path = write(join(dir, "settings.json"), original);
    const backup = write(`${path}.pipefail-backup`, "previous");
    chmodSync(path, 0o644);
    const { renameSync: renameActual } = await vi.importActual<typeof fs>("node:fs");
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renameActual(from, to);
      if (to === join(dir, "pipefail")) chmodSync(path, 0o600);
    });
    try {
      const { code, err } = await hook("install");
      expect(code).toBe(1);
      expect(err).toContain("changed while pipefail was running");
      expect(readFileSync(path, "utf8")).toBe(original);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(backup, "utf8")).toBe("previous");
      expect(readdirSync(dir).sort()).toEqual(["pipefail", "settings.json", "settings.json.pipefail-backup"]);
    } finally {
      rename.mockRestore();
    }
  });

  test.each(["install", "uninstall"])("%s refuses a settings edit during the write", async (action) => {
    const { home, hook } = setup();
    const path = write(join(home, ".claude/settings.json"), '{"model":"opus"}');
    await hook("install");
    const edited = readFileSync(path, "utf8").replace('"opus"', '"sonnet"');
    const { writeFileSync: writeActual } = await vi.importActual<typeof fs>("node:fs");
    const writer = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      writeActual(file, data, options);
      if (typeof file === "number" && typeof data === "string") writeActual(path, edited);
    });
    try {
      const { code, err } = await hook(action, ...(action === "install" ? ["--mode", "warn"] : []));
      expect(code).toBe(1);
      expect(err).toContain("changed while pipefail was running");
      expect(readFileSync(path, "utf8")).toBe(edited);
      expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe('{"model":"opus"}');
      expect(readdirSync(join(home, ".claude")).sort()).toEqual(["pipefail", "settings.json", "settings.json.pipefail-backup"]);
    } finally {
      writer.mockRestore();
    }
  });

  test("install rechecks settings after publishing the vendored copy", async () => {
    const { home, hook } = setup();
    const dir = join(home, ".claude");
    const path = join(dir, "settings.json");
    const edited = '{"model":"sonnet"}';
    const { renameSync: renameActual } = await vi.importActual<typeof fs>("node:fs");
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renameActual(from, to);
      if (to === join(dir, "pipefail")) writeFileSync(path, edited);
    });
    try {
      const { code, err } = await hook("install");
      expect(code).toBe(1);
      expect(err).toContain("changed while pipefail was running");
      expect(readFileSync(path, "utf8")).toBe(edited);
      expect(readdirSync(dir).sort()).toEqual(["pipefail", "settings.json"]);
    } finally {
      rename.mockRestore();
    }
  });

  test.skipIf(process.platform === "win32")("keeps a symbolic link and the file mode, and leaves no temporary file", async () => {
    const { base, home, hook } = setup();
    const real = write(join(base, "dotfiles/settings.json"), "{}");
    chmodSync(real, 0o600);
    mkdirSync(join(home, ".claude"));
    const path = join(home, ".claude/settings.json");
    symlinkSync(real, path);
    expect((await hook("install")).code).toBe(0);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(read(real).hooks.PreToolUse).toHaveLength(1);
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(base, "dotfiles"))).toEqual(["settings.json"]);
  });

  test.skipIf(process.platform === "win32")("never writes through a link left where the backup or the temporary file goes", async () => {
    const { base, home, hook } = setup();
    const path = join(home, ".claude/settings.json");
    write(path, '{"model":"opus"}');
    const victim = write(join(base, "victim.txt"), "keep");
    symlinkSync(victim, `${path}.pipefail-backup`);
    const oldTemporary = `settings.json.pipefail-${process.pid}.tmp`;
    symlinkSync(victim, join(home, ".claude", oldTemporary));
    expect((await hook("install")).code).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("keep");
    expect(lstatSync(`${path}.pipefail-backup`).isSymbolicLink()).toBe(false);
    expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe('{"model":"opus"}');
    expect(read(path).hooks.PreToolUse).toHaveLength(1);
    expect(lstatSync(join(home, ".claude", oldTemporary)).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(home, ".claude")).sort()).toEqual([
      "pipefail", "settings.json", `settings.json.pipefail-${process.pid}.tmp`, "settings.json.pipefail-backup",
    ]);
  });

  test.skipIf(process.platform === "win32")("refuses to use the same file for settings and its backup", async () => {
    const { cwd, hook } = setup();
    const path = join(cwd, ".claude/settings.json");
    const backup = write(`${path}.pipefail-backup`, '{"model":"opus"}');
    symlinkSync(backup, path);
    const { code, err } = await hook("install", "--project");
    expect(code).toBe(1);
    expect(err).toContain("resolves to its own backup path");
    expect(readlinkSync(path)).toBe(backup);
    expect(readFileSync(backup, "utf8")).toBe('{"model":"opus"}');
    expect(readdirSync(join(cwd, ".claude")).sort()).toEqual(["settings.json", "settings.json.pipefail-backup"]);
  });

  test.skipIf(process.platform === "win32")("the backup keeps the mode of the settings file", async () => {
    const { home, hook } = setup();
    const path = write(join(home, ".claude/settings.json"), '{"env":{"TOKEN":"x"}}');
    chmodSync(path, 0o600);
    await hook("install");
    expect(statSync(`${path}.pipefail-backup`).mode & 0o777).toBe(0o600);
  });

  test.skipIf(process.platform === "win32")("the backup mode is independent of umask", async () => {
    const { home, hook } = setup();
    const path = write(join(home, ".claude/settings.json"), "{}");
    chmodSync(path, 0o640);
    const previous = process.umask(0o077);
    try {
      expect((await hook("install")).code).toBe(0);
    } finally {
      process.umask(previous);
    }
    expect(statSync(`${path}.pipefail-backup`).mode & 0o777).toBe(0o640);
  });

  test.skipIf(process.platform === "win32").each([
    ["global", "settings.json", []],
    ["project", "settings.json", ["--project"]],
    ["local", "settings.local.json", ["--local"]],
  ] as const)("refuses a broken %s settings link without removing it", async (scope, name, flags) => {
    const { base, home, cwd, hook } = setup();
    const dir = join(scope === "global" ? home : cwd, ".claude");
    mkdirSync(dir);
    const link = join(dir, name);
    symlinkSync(join(base, "missing.json"), link);
    for (const action of ["install", "uninstall"]) {
      const { code, err } = await hook(action, ...flags);
      expect(code).toBe(1);
      expect(err).toContain("is a link whose target does not exist");
    }
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir)).toEqual([name]);
  });

  test.skipIf(process.platform === "win32")("refuses a broken .claude directory link in user scope", async () => {
    const { base, home, hook } = setup();
    const dir = join(home, ".claude");
    symlinkSync(join(base, "missing"), dir);
    for (const action of ["install", "uninstall"]) {
      const { code, err } = await hook(action);
      expect(code).toBe(1);
      expect(err).toContain(`${dir} is a link whose target does not exist`);
    }
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
  });

  test.skipIf(process.platform === "win32").each([
    ["settings.json", "--project"],
    ["settings.local.json", "--local"],
  ])("refuses a project's %s that is a link out of the project", async (name, flag) => {
    const { base, cwd, hook } = setup();
    const outside = write(join(base, "elsewhere/settings.json"), '{"model":"opus"}');
    mkdirSync(join(cwd, ".claude"));
    symlinkSync(outside, join(cwd, ".claude", name));
    for (const action of ["install", "uninstall"]) {
      const { code, out, err } = await hook(action, flag);
      expect(code).toBe(1);
      expect(out + err).toContain("is a link that leads out of this project");
    }
    expect(readFileSync(outside, "utf8")).toBe('{"model":"opus"}');
    expect(readdirSync(join(cwd, ".claude"))).toEqual([name]);
    expect(readdirSync(join(base, "elsewhere"))).toEqual(["settings.json"]);
  });

  test.skipIf(process.platform === "win32").each([
    ["--project", "settings.json", "settings.json"],
    ["--local", "settings.local.json", "settings.local.json"],
    ["--project", "settings.json", "settings.local.json"],
    ["--local", "settings.local.json", "settings.json"],
  ])("%s refuses when %s is the target and %s resolves inside the vendored copy", async (flag, name, linkName) => {
    const { cwd, distDir, hook } = setup();
    expect((await hook("install", flag)).code).toBe(0);
    const dir = join(cwd, ".claude");
    const path = join(dir, name);
    const target = join(dir, linkName);
    const current = readFileSync(path, "utf8");
    const vendored = join(dir, "pipefail");
    const manifest = readFileSync(join(vendored, "package.json"), "utf8");
    const prefs = write(join(vendored, "prefs.json"), current);
    write(join(distDir, "cli.js"), "// updated\n");
    if (path === target) unlinkSync(path);
    const link = join("pipefail", "prefs.json");
    symlinkSync(link, target);
    const entries = readdirSync(dir).sort();
    for (const action of ["install", "uninstall"]) {
      const { code, err } = await hook(action, flag, ...(action === "install" ? ["--mode", "warn"] : []));
      expect(code).toBe(1);
      expect(err).toContain(`${target} resolves inside ${vendored}`);
      expect(readlinkSync(target)).toBe(link);
      expect(readFileSync(prefs, "utf8")).toBe(current);
      expect(readFileSync(path, "utf8")).toBe(current);
      expect(readdirSync(dir).sort()).toEqual(entries);
      expect(readdirSync(vendored).sort()).toEqual(["dist", "package.json", "prefs.json"]);
      expect(readFileSync(join(vendored, "package.json"), "utf8")).toBe(manifest);
      expect(readFileSync(join(vendored, "dist", "cli.js"), "utf8")).toBe("// cli\n");
      expect(readFileSync(join(vendored, "dist", "shell", "split.js"), "utf8")).toBe("// split\n");
    }
  });

  test.skipIf(process.platform === "win32").each(["settings.json", "settings.local.json"])(
    "refuses an intermediate link from %s through the vendor directory by identity",
    async (name) => {
      const { cwd, hook } = setup();
      expect((await hook("install", "--project")).code).toBe(0);
      const dir = join(cwd, ".claude");
      const vendored = join(dir, "pipefail");
      const original = readFileSync(join(dir, "settings.json"), "utf8");
      const prefs = write(join(cwd, "prefs.json"), original);
      const middle = join(vendored, "dist/prefs.json");
      symlinkSync(prefs, middle);
      // On a case-sensitive filesystem, use a directory alias to exercise the identity check.
      const alias = join(dir, "PIPEFAIL");
      if (!existsSync(alias)) symlinkSync("pipefail", alias, "dir");
      const settings = join(dir, name);
      if (existsSync(settings)) unlinkSync(settings);
      symlinkSync(join("PIPEFAIL", "dist", "prefs.json"), settings);
      const entries = readdirSync(dir).sort();
      for (const action of ["install", "uninstall"]) {
        const { code, err } = await hook(action, "--project");
        expect(code).toBe(1);
        expect(err).toContain(`${settings} resolves inside ${vendored}`);
        expect(readlinkSync(middle)).toBe(prefs);
        expect(readFileSync(settings, "utf8")).toBe(original);
        expect(readdirSync(dir).sort()).toEqual(entries);
      }
    },
  );

  test.skipIf(process.platform === "win32")("refuses a directory link chain that passes through the vendor directory", async () => {
    const { cwd, hook } = setup();
    expect((await hook("install", "--project")).code).toBe(0);
    const dir = join(cwd, ".claude");
    const vendored = join(dir, "pipefail");
    const settings = join(dir, "settings.json");
    const installed = readFileSync(settings, "utf8");
    const config = join(cwd, "config");
    write(join(config, "prefs.json"), installed);
    symlinkSync(config, join(vendored, "config"), "dir");
    symlinkSync(join(vendored, "config"), join(cwd, "alias"), "dir");
    unlinkSync(settings);
    symlinkSync(join(cwd, "alias", "prefs.json"), settings);
    for (const action of ["install", "uninstall"]) {
      const { code, err } = await hook(action, "--project");
      expect(code).toBe(1);
      expect(err).toContain(`${settings} resolves inside ${vendored}`);
      expect(readFileSync(settings, "utf8")).toBe(installed);
      expect(existsSync(join(dir, "pipefail.lock"))).toBe(false);
    }
  });

  test.skipIf(process.platform === "win32").each([
    ["settings.json", "settings.json.pipefail-backup"],
    ["settings.local.json", "SETTINGS.JSON.PIPEFAIL-BACKUP"],
    ["settings.local.json", "settings.local.json.pipefail-backup.pending"],
    ["settings.local.json", "PIPEFAIL.LOCK"],
  ])("refuses links from %s through the reserved name %s", async (name, reserved) => {
    const { cwd, hook } = setup();
    const dir = join(cwd, ".claude");
    const prefs = write(join(cwd, "prefs.json"), '{"model":"opus"}');
    const base = write(join(dir, "settings.json"), '{"model":"sonnet"}');
    const path = join(dir, name);
    const pending = write(`${base}.pipefail-backup.pending`, "pending contents");
    const alias = join(cwd, "claude-alias");
    symlinkSync(dir, alias, "dir");
    const middle = join(cwd, "middle.json");
    symlinkSync(join(alias, reserved), middle);
    if (reserved !== "PIPEFAIL.LOCK") symlinkSync(prefs, join(dir, reserved));
    if (existsSync(path)) unlinkSync(path);
    symlinkSync(middle, path);
    const before = readdirSync(dir).sort();
    for (const action of ["install", "uninstall"]) {
      const { code, err } = await hook(action, "--project");
      expect(code).toBe(1);
      expect(err).toContain(`${path} resolves to`);
      expect(err).toContain(reserved.endsWith(".pipefail-backup") ? "its own backup path" : "a pipefail backup, pending backup, or lock path");
      expect(readFileSync(pending, "utf8")).toBe("pending contents");
      expect(readFileSync(prefs, "utf8")).toBe('{"model":"opus"}');
      expect(readdirSync(dir).sort()).toEqual(before);
    }
  });

  test.skipIf(process.platform === "win32")("refuses settings chains longer than 32 links", async () => {
    const { home, hook } = setup();
    const dir = join(home, ".claude");
    const original = '{"model":"opus"}';
    const file = write(join(dir, "original.json"), original);
    let next = file;
    for (let i = 0; i < 32; i++) {
      const link = join(dir, `link-${i}.json`);
      symlinkSync(next, link);
      next = link;
    }
    const settings = join(dir, "settings.json");
    symlinkSync(next, settings);
    const { code, err } = await hook("install");
    expect(code).toBe(1);
    expect(err).toContain("is a link whose target could not be resolved");
    expect(existsSync(join(dir, "pipefail"))).toBe(false);
    expect(existsSync(join(dir, "pipefail.lock"))).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(original);
    unlinkSync(settings);
    symlinkSync(join(dir, "link-1.json"), settings); // a short chain, so directory links in the temp path cannot reach the limit
    expect((await hook("install")).code).toBe(0);
    expect(read(file).hooks.PreToolUse).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")("refuses a project whose .claude is a link out of the project", async () => {
    const { base, cwd, hook } = setup();
    mkdirSync(join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(cwd, ".claude"));
    expect((await hook("install", "--project")).code).toBe(1);
    expect(readdirSync(join(base, "elsewhere"))).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a link inside the project is still followed", async () => {
    const { cwd, hook } = setup();
    const real = write(join(cwd, "config/claude-settings.json"), "{}");
    mkdirSync(join(cwd, ".claude"));
    symlinkSync(real, join(cwd, ".claude/settings.json"));
    expect((await hook("install", "--project")).code).toBe(0);
    expect(read(real).hooks.PreToolUse).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")("a link to ..config is within the project", async () => {
    const { cwd, hook } = setup();
    const real = write(join(cwd, "..config/settings.json"), "{}");
    mkdirSync(join(cwd, ".claude"));
    const link = join(cwd, ".claude/settings.json");
    symlinkSync(real, link);
    expect((await hook("install", "--project")).code).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(real).hooks.PreToolUse).toHaveLength(1);
  });

  test("uninstall leaves no empty objects behind", async () => {
    const { home, hook } = setup();
    await hook("install");
    await hook("uninstall");
    expect(read(join(home, ".claude/settings.json"))).toEqual({});
  });

  test.each(["{ not json", "", "[]", '{"hooks":[]}', '{"hooks":{"PreToolUse":{}}}'])(
    "refuses a settings file it does not understand: %j",
    async (text) => {
      const { home, hook } = setup();
      const path = write(join(home, ".claude/settings.json"), text);
      for (const action of ["install", "uninstall"]) {
        const { code, err } = await hook(action);
        expect(code).toBe(1);
        expect(err).toContain("Nothing was changed");
      }
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(readdirSync(join(home, ".claude"))).toEqual(["settings.json"]);
    },
  );

  test("never deletes a pipefail directory it did not create", async () => {
    const { home, hook } = setup();
    const mine = write(join(home, ".claude/pipefail/notes.md"), "mine");
    expect((await hook("install")).code).toBe(1);
    expect((await hook("uninstall")).code).toBe(1);
    expect(readFileSync(mine, "utf8")).toBe("mine");
  });

  test("reinstalling from the vendored copy keeps the copy", async () => {
    const { home, cwd, hook } = setup();
    await hook("install");
    const vendored = join(home, ".claude/pipefail/dist");
    expect((await cli(["hook", "install", "--mode", "warn"], { home, cwd, distDir: vendored })).code).toBe(0);
    expect(existsSync(join(vendored, "cli.js"))).toBe(true);
  });

  test("a new version replaces the old copy completely", async () => {
    const { home, distDir, hook } = setup();
    await hook("install");
    writeFileSync(join(home, ".claude/pipefail/dist/stale.js"), "");
    writeFileSync(join(distDir, "cli.js"), "// new\n");
    await hook("install");
    expect(existsSync(join(home, ".claude/pipefail/dist/stale.js"))).toBe(false);
    expect(readFileSync(join(home, ".claude/pipefail/dist/cli.js"), "utf8")).toBe("// new\n");
  });

  test("project and local installs share the copy until the last one goes", async () => {
    const { cwd, hook } = setup();
    await hook("install", "--project");
    await hook("install", "--local");
    await hook("uninstall", "--local");
    expect(existsSync(join(cwd, ".claude/pipefail/dist/cli.js"))).toBe(true);
    await hook("uninstall", "--project");
    expect(existsSync(join(cwd, ".claude/pipefail"))).toBe(false);
  });

  test("--print changes nothing", async () => {
    const { home, hook } = setup();
    const { code, out } = await hook("install", "--print");
    expect(code).toBe(0);
    expect(out).toContain('"PreToolUse"');
    expect(out).toContain(join(home, ".claude/settings.json"));
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });
});
