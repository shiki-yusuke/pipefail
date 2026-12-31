import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { isOurs } from "../src/hook/install.js";
import { cli, tempDir, write } from "./helpers.js";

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
    symlinkSync(victim, `${path}.pipefail-${process.pid}.tmp`);
    expect((await hook("install")).code).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("keep");
    expect(lstatSync(`${path}.pipefail-backup`).isSymbolicLink()).toBe(false);
    expect(readFileSync(`${path}.pipefail-backup`, "utf8")).toBe('{"model":"opus"}');
    expect(read(path).hooks.PreToolUse).toHaveLength(1);
    expect(readdirSync(join(home, ".claude")).sort()).toEqual(["pipefail", "settings.json", "settings.json.pipefail-backup"]);
  });

  test.skipIf(process.platform === "win32")("the backup keeps the mode of the settings file", async () => {
    const { home, hook } = setup();
    const path = write(join(home, ".claude/settings.json"), '{"env":{"TOKEN":"x"}}');
    chmodSync(path, 0o600);
    await hook("install");
    expect(statSync(`${path}.pipefail-backup`).mode & 0o777).toBe(0o600);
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
