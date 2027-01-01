import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, cpSync, existsSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";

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
const LOCK_NAME = "pipefail.lock";
// Every link met on the way counts, directory links included. 32 is the smallest OS limit (macOS).
const MAX_SETTINGS_LINKS = 32;

const backupPath = (path: string): string => `${path}.pipefail-backup`;
const pendingPath = (path: string): string => `${backupPath(path)}.pending`;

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

function brokenLink(path: string, missing: boolean): Refusal {
  const reason = missing ? "whose target does not exist" : "whose target could not be resolved";
  return new Refusal(`${path} is a link ${reason}. Nothing was changed.`);
}

/** A project's .claude directory and settings target must stay inside the project. */
function checkContained(path: string, target: string, root: string | undefined): void {
  if (root !== undefined && !isWithin(root, target)) {
    throw new Refusal(`${path} is a link that leads out of this project. Nothing was changed.`);
  }
}

function withSettingsLock(path: string, root: string | undefined, change: (directory: string) => string): string {
  const dir = dirname(path);
  const info = lstatIfPresent(dir);
  if (info) {
    try {
      checkContained(dir, realpathSync(dir), root);
    } catch (error) {
      if (!info.isSymbolicLink() || error instanceof Refusal) throw error;
      throw brokenLink(dir, (error as NodeJS.ErrnoException).code === "ENOENT");
    }
  }
  mkdirSync(dir, { recursive: true });
  const directory = realpathSync(dir);
  checkContained(dir, directory, root);
  const lock = join(directory, LOCK_NAME);
  let fd: number;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Refusal(`${lock} already exists. If no other hook install or uninstall is running, remove this file and try again.`);
  }
  try {
    closeSync(fd);
    return change(directory);
  } finally {
    rmSync(lock, { force: true });
  }
}

function publishPending(path: string): void {
  const pending = pendingPath(path);
  const info = lstatIfPresent(pending);
  if (!info) return;
  try {
    if (!info.isFile()) throw new Error("the pending backup is not a regular file");
    renameSync(pending, backupPath(path));
  } catch (error) {
    throw new Refusal(`Could not publish the pending backup at ${pending}: ${errorMessage(error)}`);
  }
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
  directory: string,
  install?: () => void,
): string | undefined {
  const { settings, file: initialTarget, original, mode } = current;
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  const changed = () => new Refusal(`${path} changed while pipefail was running. Run the command again.`);
  const checkUnchanged = (): void => {
    const target = checkTarget();
    if (target !== initialTarget || realpathSync(dirname(path)) !== directory) throw changed();
    if (target !== undefined) {
      try {
        if (!original?.equals(readFileSync(target)) || (statSync(target).mode & 0o7777) !== mode) throw changed();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw changed();
        throw error;
      }
    }
  };
  if (original?.equals(Buffer.from(text))) {
    checkUnchanged();
    install?.();
    if (install) checkUnchanged();
    return undefined;
  }

  const destination = join(directory, basename(path));
  const file = initialTarget ?? destination; // a symbolic link stays one
  const copy = backupPath(destination);
  const temporary = stageFile(file, text, mode);
  let backup: string | undefined;
  try {
    if (install) {
      if (original) backup = stageFile(copy, original, mode);
      checkUnchanged();
      install();
    }
    checkUnchanged();
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    if (backup) rmSync(backup, { force: true });
    throw error;
  }
  if (backup === undefined) return undefined;
  try {
    renameSync(backup, copy);
  } catch (error) {
    const pending = pendingPath(destination);
    try {
      renameSync(backup, pending);
      backup = pending;
    } catch {
      // The staged file already contains the previous settings. Keep it where it is.
    }
    throw new Refusal(`Settings were updated, but the backup could not be published: ${errorMessage(error)}. Settings before this change are saved at ${backup}`);
  }
  return backupPath(path);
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

function fileIdentity(path: string): { dev: bigint; ino: bigint } | undefined {
  return statSync(path, { bigint: true, throwIfNoEntry: false });
}

type FileIdentity = NonNullable<ReturnType<typeof fileIdentity>>;

function sameFile(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

/** Check every link in both chains before touching any file that pipefail can replace or remove. */
function settingsTargets(path: string, other: string | undefined, vendored: string, root: string | undefined): {
  target: string | undefined;
  otherTarget: string | undefined;
} {
  const directory = realpathSync.native(dirname(path));
  const directoryIdentity = fileIdentity(directory);
  const vendorIdentity = fileIdentity(vendored);
  const files = other === undefined ? [path] : [path, other];
  const reserved = new Set([LOCK_NAME, ...files.flatMap((file) => [backupPath(basename(file)), pendingPath(basename(file))])]);
  const separator = sep === "\\" ? /[\\/]/ : "/";
  const resolveLinks = (settings: string, allowBroken: boolean): string | undefined => {
    let parent = directory;
    const parts = [basename(settings)];
    let links = 0;
    while (parts.length > 0) {
      const part = parts.pop()!;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        parent = dirname(parent);
        continue;
      }
      const name = part.toLowerCase();
      if (reserved.has(name) && sameFile(fileIdentity(parent), directoryIdentity)) {
        const conflict = name === basename(backupPath(settings)) ? "its own backup path" : "a pipefail backup, pending backup, or lock path";
        throw new Refusal(`${settings} resolves to ${conflict}. Nothing was changed.`);
      }
      const entry = join(parent, part);
      const info = lstatSync(entry, { bigint: true, throwIfNoEntry: false });
      if (!info) {
        if (links > 0 && !allowBroken) throw brokenLink(settings, true);
        return undefined;
      }
      if (sameFile(info, vendorIdentity)) {
        throw new Refusal(`${settings} resolves inside ${vendored}. Nothing was changed.`);
      }
      if (info.isSymbolicLink()) {
        if (++links > MAX_SETTINGS_LINKS) throw brokenLink(settings, false);
        const target = readlinkSync(entry);
        const absoluteRoot = parse(target).root;
        if (absoluteRoot) parent = absoluteRoot;
        // Resolve one component at a time so directory links are followed before any .. in the target.
        parts.push(...target.slice(absoluteRoot.length).split(separator).reverse());
      } else {
        if (parts.length > 0 && !info.isDirectory()) throw brokenLink(settings, false);
        parent = entry;
      }
    }
    return parent;
  };

  const target = resolveLinks(path, false);
  if (target !== undefined) checkContained(path, target, root);
  return { target, otherTarget: other === undefined ? undefined : resolveLinks(other, true) };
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
    const previous = lstatIfPresent(dir) ? `${dir}.old-${randomUUID()}` : undefined;
    if (previous) renameSync(dir, previous);
    try {
      renameSync(staging, dir);
    } catch (error) {
      if (previous) {
        try {
          renameSync(previous, dir);
        } catch (restoreError) {
          throw new Refusal(`Could not publish ${dir}: ${errorMessage(error)}. The previous copy is at ${previous}: ${errorMessage(restoreError)}`);
        }
      }
      throw error;
    }
    if (previous) rmSync(previous, { recursive: true });
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

function guarded(fn: () => string): Outcome {
  try {
    return { code: 0, message: fn() };
  } catch (error) {
    const reason = errorMessage(error);
    return { code: 1, message: error instanceof Refusal ? reason : `Could not finish: ${reason}` };
  }
}

const scopeFlag = (scope: Scope): string => (scope === "global" ? "" : ` --${scope}`);

interface HookEdit {
  path: string;
  vendored: string;
  other: string | undefined;
  otherTarget: string | undefined;
  directory: string;
  current: SettingsSnapshot;
  checkTarget: () => string | undefined;
}

function editHook(scope: Scope, ctx: HookContext, change: (edit: HookEdit) => string): Outcome {
  const { settings: path, vendored } = hookPaths(scope, ctx);
  return guarded(() => {
    const root = scope === "global" ? undefined : realpathSync(ctx.cwd);
    return withSettingsLock(path, root, (directory) => {
      const other = otherSettings(scope, ctx);
      const { target, otherTarget } = settingsTargets(path, other, vendored, root);
      const checkTarget = () => settingsTargets(path, other, vendored, root).target;
      publishPending(join(directory, basename(path)));
      checkVendored(vendored);
      const current = readSettings(path, target);
      return change({ path, vendored, other, otherTarget, directory, current, checkTarget });
    });
  });
}

export function installHook(scope: Scope, mode: Mode, ctx: HookContext): Outcome {
  return editHook(scope, ctx, ({ path, vendored, directory, current, checkTarget }) => {
    const { settings } = current;
    if (!existsSync(join(ctx.distDir, "cli.js"))) throw new Refusal(`${ctx.distDir} has no cli.js. Run the build first.`);
    const event = EVENTS[mode];
    const { removed, index } = removeOurs(settings, (h) => isOurs(h, scope, vendored), event);
    settings.hooks ??= {};
    const hooks = settings.hooks as Json;
    const entries = (hooks[event] ??= []) as unknown[];
    entries.splice(index === -1 ? entries.length : index, 0, hookEntry(scope, mode, vendored));
    const backup = writeSettings(path, current, checkTarget, directory, () => {
      vendor(ctx, vendored, checkTarget);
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
  return editHook(scope, ctx, ({ path, vendored, other, otherTarget, directory, current, checkTarget }) => {
    const lines: string[] = [];
    const { removed } = removeOurs(current.settings, (h) => isOurs(h, scope, vendored));
    if (removed > 0) {
      writeSettings(path, current, checkTarget, directory);
      lines.push(`Removed the pipefail hook from ${path}`);
    }
    // project and local settings share one copy: keep it while the other file still uses it
    if (existsSync(vendored)) {
      if (otherTarget && existsSync(otherTarget) && readFileSync(otherTarget, "utf8").includes(PROJECT_CLI)) {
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
