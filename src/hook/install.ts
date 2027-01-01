import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, cpSync, existsSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

export type Scope = "global" | "project" | "local";
export type Mode = "guard" | "warn";

export interface HookContext {
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  /** The running package's `dist/`. */
  distDir: string;
  version: string;
}

export interface Outcome {
  code: 0 | 1;
  message: string;
}

const EVENTS = { guard: "PreToolUse", warn: "PostToolUse" } as const;
const VENDORED_NAME = "pipefail-vendored";
const PROJECT_CLI = "$CLAUDE_PROJECT_DIR/.claude/pipefail/dist/cli.js";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

class Refusal extends Error {}

function isWithin(dir: string, target: string): boolean {
  const path = relative(dir, target);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

export function hookPaths(scope: Scope, ctx: HookContext): { settings: string; vendored: string } {
  const dir = scope === "global" ? ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, ".claude") : join(ctx.cwd, ".claude");
  return {
    settings: join(dir, scope === "local" ? "settings.local.json" : "settings.json"),
    vendored: join(dir, "pipefail"),
  };
}

function hookEntry(scope: Scope, mode: Mode, vendored: string): Json {
  const cli = scope === "global" ? join(vendored, "dist", "cli.js").replace(/[\\"$`]/g, "\\$&") : PROJECT_CLI;
  const command = `node "${cli}" hook ${mode === "guard" ? "pre" : "post"}-tool-use`;
  return { matcher: "Bash", hooks: [{ type: "command", command, timeout: 5 }] };
}

function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

interface SettingsSnapshot {
  settings: Json;
  file?: string;
  original?: Buffer;
  mode?: number;
}

function readSettings(path: string, file: string | undefined): SettingsSnapshot {
  if (file === undefined) return { settings: {} };
  const mode = statSync(file).mode & 0o7777;
  const original = readFileSync(file);
  let settings: unknown;
  try {
    settings = JSON.parse(original.toString("utf8"));
  } catch {
    throw new Refusal(`${path} is not valid JSON. Nothing was changed; fix the file and try again.`);
  }
  if (
    !isObject(settings) ||
    (settings.hooks !== undefined && !isObject(settings.hooks)) ||
    Object.values(EVENTS).some((e) => {
      const list = (settings.hooks as Json | undefined)?.[e];
      return list !== undefined && !Array.isArray(list);
    })
  ) {
    throw new Refusal(`${path} does not have the shape of a Claude Code settings file. Nothing was changed.`);
  }
  return { settings, file, original, mode };
}

/**
 * A project's `.claude` directory and settings file come with the repository, so they can be links
 * that somebody else made. Such a link must not lead out of the project.
 */
function checkContained(scope: Scope, path: string, ctx: HookContext): string | undefined {
  const root = scope === "global" ? undefined : realpathSync(ctx.cwd);
  for (const entry of [dirname(path), path]) {
    const info = lstatIfPresent(entry);
    if (!info) return undefined;
    let target: string;
    try {
      target = realpathSync(entry);
    } catch (error) {
      if (!info.isSymbolicLink()) throw error;
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      const reason = missing ? "whose target does not exist" : "whose target could not be resolved";
      throw new Refusal(`${entry} is a link ${reason}. Nothing was changed.`);
    }
    if (root !== undefined && !isWithin(root, target)) {
      throw new Refusal(`${entry} is a link that leads out of this project. Nothing was changed.`);
    }
    if (entry === path) return target;
  }
  return undefined;
}

/** Return a complete temporary file next to its destination. Only clean up after a successful open. */
function stageFile(path: string, content: string | Buffer, mode: number | undefined): string {
  const temporary = join(dirname(path), `.pipefail-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", mode === undefined ? 0o666 : 0o600);
  try {
    try {
      writeFileSync(fd, content);
      if (mode !== undefined) fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return temporary;
}

/**
 * Replace settings in one step. On install, prepare the backup and settings before publishing either.
 */
function writeSettings(
  path: string,
  current: SettingsSnapshot,
  checkTarget: () => string | undefined,
  install?: () => void,
): string | undefined {
  const { settings, file: initialTarget, original, mode } = current;
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  const changed = () => new Refusal(`${path} changed while pipefail was running. Run the command again.`);
  const checkUnchanged = (directory?: string): void => {
    const target = checkTarget();
    if (target !== initialTarget || (directory !== undefined && realpathSync(dirname(path)) !== directory)) throw changed();
    if (target !== undefined) {
      try {
        if (!original?.equals(readFileSync(target))) throw changed();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw changed();
        throw error;
      }
    }
  };
  if (original?.equals(Buffer.from(text))) {
    checkUnchanged();
    install?.();
    return undefined;
  }

  mkdirSync(dirname(path), { recursive: true });
  const directory = realpathSync(dirname(path));
  const file = initialTarget ?? join(directory, basename(path)); // a symbolic link stays one
  const copy = `${join(directory, basename(path))}.pipefail-backup`;
  if (install && file === copy) {
    throw new Refusal(`${path} resolves to its own backup path. Nothing was changed.`);
  }
  const temporary = stageFile(file, text, mode);
  let backup: string | undefined;
  let settingsWritten = false;
  try {
    if (install) {
      if (original) backup = stageFile(copy, original, mode);
      checkUnchanged(directory);
      install();
    }
    checkUnchanged(directory);
    renameSync(temporary, file);
    settingsWritten = true;
    if (backup === undefined) return undefined;
    renameSync(backup, copy);
    return `${path}.pipefail-backup`;
  } catch (error) {
    if (!settingsWritten) rmSync(temporary, { force: true });
    if (backup) rmSync(backup, { force: true });
    throw error;
  }
}

const slashes = (path: string): string => path.replace(/\\/g, "/");

/** Whether a hook runs the copy of pipefail in `vendored`. Another pipefail elsewhere belongs to somebody else. */
export function isOurs(hook: unknown, scope: Scope, vendored: string): boolean {
  if (!isObject(hook) || typeof hook.command !== "string") return false;
  const command = slashes(hook.command.replace(/\\([\\"$`])/g, "$1"));
  const own = [`${slashes(vendored)}/dist/cli.js`, ...(scope === "global" ? [] : [PROJECT_CLI])];
  return own.some((cli) => {
    const at = command.indexOf(cli);
    return at !== -1 && /^$|[\s"']/.test(command.charAt(at - 1)) && /^$|[\s"']/.test(command.charAt(at + cli.length));
  });
}

/**
 * Remove our hooks, keeping everything else. Returns how many were removed and
 * where the first one of `event` was, so that a new entry can take its place.
 */
function removeOurs(settings: Json, ours: (hook: unknown) => boolean, event?: string): { removed: number; index: number } {
  const hooks = settings.hooks as Json | undefined;
  let removed = 0;
  let index = -1;
  if (!hooks) return { removed, index };
  for (const name of Object.values(EVENTS)) {
    const entries = hooks[name] as unknown[] | undefined;
    if (!entries) continue;
    const kept: unknown[] = [];
    let removedHere = 0;
    for (const entry of entries) {
      const list = isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
      const others = list.filter((h) => !ours(h));
      if (others.length === list.length) {
        kept.push(entry);
        continue;
      }
      if (name === event && index === -1) index = kept.length;
      removedHere += list.length - others.length;
      if (others.length > 0) kept.push({ ...(entry as Json), hooks: others });
    }
    if (removedHere === 0) continue;
    removed += removedHere;
    if (kept.length > 0) hooks[name] = kept;
    else if (name !== event) delete hooks[name];
    else hooks[name] = [];
  }
  if (removed > 0 && Object.keys(hooks).length === 0) delete settings.hooks;
  return { removed, index };
}

/** Refuse to delete a directory that this tool did not create. */
function checkVendored(dir: string): void {
  if (!lstatIfPresent(dir)) return;
  try {
    if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name === VENDORED_NAME) return;
  } catch {
    // no readable package.json: not ours
  }
  throw new Refusal(`${dir} exists but was not created by pipefail. Nothing was changed.`);
}

function otherSettings(scope: Scope, ctx: HookContext): string | undefined {
  return scope === "global" ? undefined : hookPaths(scope === "project" ? "local" : "project", ctx).settings;
}

/** Neither settings file may live in the directory that install or uninstall can remove. */
function checkSettingsOutsideVendor(dir: string, path: string, target: string | undefined, other: string | undefined): void {
  if (!lstatIfPresent(dir)) return;
  const vendorRoot = realpathSync(dir);
  const check = (settings: string, file: string | undefined): void => {
    if (file !== undefined && isWithin(vendorRoot, file)) {
      throw new Refusal(`${settings} resolves inside ${dir}. Nothing was changed.`);
    }
  };
  check(path, target);
  if (other !== undefined) {
    let file: string;
    try {
      file = realpathSync(other);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    check(other, file);
  }
}

function vendor(ctx: HookContext, dir: string, checkSettings: () => void): void {
  const target = join(dir, "dist");
  if (existsSync(target) && realpathSync(target) === realpathSync(ctx.distDir)) return; // running from the copy itself
  const staging = mkdtempSync(`${dir}.new-`);
  try {
    cpSync(ctx.distDir, join(staging, "dist"), { recursive: true });
    const manifest = { name: VENDORED_NAME, version: ctx.version, type: "module" };
    writeFileSync(join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    chmodSync(staging, 0o777 & ~process.umask());
    checkVendored(dir);
    checkSettings();
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function guarded(fn: () => string): Outcome {
  try {
    return { code: 0, message: fn() };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { code: 1, message: error instanceof Refusal ? reason : `Could not finish: ${reason}` };
  }
}

const scopeFlag = (scope: Scope): string => (scope === "global" ? "" : ` --${scope}`);

export function installHook(scope: Scope, mode: Mode, ctx: HookContext): Outcome {
  const { settings: path, vendored } = hookPaths(scope, ctx);
  return guarded(() => {
    const checkTarget = () => checkContained(scope, path, ctx);
    const target = checkTarget();
    const other = otherSettings(scope, ctx);
    checkVendored(vendored);
    checkSettingsOutsideVendor(vendored, path, target, other);
    const current = readSettings(path, target);
    const { settings } = current;
    if (!existsSync(join(ctx.distDir, "cli.js"))) throw new Refusal(`${ctx.distDir} has no cli.js. Run the build first.`);
    const event = EVENTS[mode];
    const { removed, index } = removeOurs(settings, (h) => isOurs(h, scope, vendored), event);
    settings.hooks ??= {};
    const hooks = settings.hooks as Json;
    const entries = (hooks[event] ??= []) as unknown[];
    entries.splice(index === -1 ? entries.length : index, 0, hookEntry(scope, mode, vendored));
    const backup = writeSettings(path, current, checkTarget, () => {
      vendor(ctx, vendored, () => checkSettingsOutsideVendor(vendored, path, checkTarget(), other));
    });

    const effect =
      mode === "guard"
        ? "Commands that hide the exit code of a check are now blocked before they run."
        : "Runs whose exit code was hidden are now pointed out to the agent when they fail or show no recognised result.";
    return [
      `${removed > 0 ? "Updated" : "Installed"} the ${event} hook (${mode}) in ${path}`,
      `Copied pipefail ${ctx.version} to ${vendored}`,
      ...(backup ? [`Settings before this change: ${backup}`] : []),
      "",
      effect,
      ...(scope === "project" ? [`To share it with your team, commit ${basename(vendored)}/ too; \`dist/\` may be in .gitignore.`] : []),
      `Undo: npx pipefail hook uninstall${scopeFlag(scope)}`,
    ].join("\n");
  });
}

export function printHook(scope: Scope, mode: Mode, ctx: HookContext): Outcome {
  const { settings, vendored } = hookPaths(scope, ctx);
  const snippet = { hooks: { [EVENTS[mode]]: [hookEntry(scope, mode, vendored)] } };
  return { code: 0, message: `${JSON.stringify(snippet, null, 2)}\n\nTarget: ${settings}\nNothing was changed.` };
}

export function uninstallHook(scope: Scope, ctx: HookContext): Outcome {
  const { settings: path, vendored } = hookPaths(scope, ctx);
  return guarded(() => {
    const checkTarget = () => checkContained(scope, path, ctx);
    const target = checkTarget();
    const other = otherSettings(scope, ctx);
    checkVendored(vendored);
    checkSettingsOutsideVendor(vendored, path, target, other);
    const current = readSettings(path, target);
    const lines: string[] = [];
    const { removed } = removeOurs(current.settings, (h) => isOurs(h, scope, vendored));
    if (removed > 0) {
      writeSettings(path, current, checkTarget);
      lines.push(`Removed the pipefail hook from ${path}`);
    }
    // project and local settings share one copy: keep it while the other file still uses it
    if (existsSync(vendored)) {
      if (other && existsSync(other) && readFileSync(other, "utf8").includes(PROJECT_CLI)) {
        lines.push(`Kept ${vendored}: ${other} still uses it`);
      } else {
        rmSync(vendored, { recursive: true, force: true });
        lines.push(`Removed ${vendored}`);
      }
    }
    if (lines.length === 0) return `Nothing to remove: no pipefail hook in ${path}`;
    lines.push(`Undo: npx pipefail hook install${scopeFlag(scope)}`);
    return lines.join("\n");
  });
}
