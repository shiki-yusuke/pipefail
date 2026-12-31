import {
  chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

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

function readSettings(path: string): Json {
  if (!existsSync(path)) return {};
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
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
  return settings;
}

/**
 * A project's `.claude` directory and settings file come with the repository, so they can be links
 * that somebody else made. Such a link must not lead out of the project.
 */
function checkContained(scope: Scope, path: string, ctx: HookContext): void {
  if (scope === "global") return;
  const root = realpathSync(ctx.cwd);
  for (const entry of [dirname(path), path]) {
    if (!existsSync(entry)) continue;
    const inside = relative(root, realpathSync(entry));
    if (inside.startsWith("..") || isAbsolute(inside)) {
      throw new Refusal(`${entry} is a link that leads out of this project. Nothing was changed.`);
    }
  }
}

/** Write a new file. Whatever has the name now is removed first: a link is unlinked, never written through. */
function writeFresh(path: string, content: string | Uint8Array, mode: number): void {
  rmSync(path, { force: true });
  writeFileSync(path, content, { flag: "wx", mode });
}

/**
 * Replace the settings file in one step, so that nobody reads half of it. With `backup`,
 * the content it replaces is kept next to it, and the path of that copy is returned.
 */
function writeSettings(path: string, settings: Json, backup: boolean): string | undefined {
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  const exists = existsSync(path);
  if (exists && readFileSync(path, "utf8") === text) return undefined;
  const mode = exists ? statSync(path).mode & 0o777 : 0o666;
  const copy = exists && backup ? `${path}.pipefail-backup` : undefined;
  if (copy) writeFresh(copy, readFileSync(path), mode);
  const file = exists ? realpathSync(path) : path; // a symbolic link stays one
  const temporary = `${file}.pipefail-${process.pid}.tmp`;
  try {
    writeFresh(temporary, text, mode);
    if (exists) chmodSync(temporary, mode);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return copy;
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
  if (!existsSync(dir)) return;
  try {
    if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name === VENDORED_NAME) return;
  } catch {
    // no readable package.json: not ours
  }
  throw new Refusal(`${dir} exists but was not created by pipefail. Nothing was changed.`);
}

function vendor(ctx: HookContext, dir: string): void {
  const target = join(dir, "dist");
  if (existsSync(target) && realpathSync(target) === realpathSync(ctx.distDir)) return; // running from the copy itself
  const staging = `${dir}.new`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  cpSync(ctx.distDir, join(staging, "dist"), { recursive: true });
  const manifest = { name: VENDORED_NAME, version: ctx.version, type: "module" };
  writeFileSync(join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  rmSync(dir, { recursive: true, force: true });
  renameSync(staging, dir);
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
    checkContained(scope, path, ctx);
    const settings = readSettings(path);
    checkVendored(vendored);
    if (!existsSync(join(ctx.distDir, "cli.js"))) throw new Refusal(`${ctx.distDir} has no cli.js. Run the build first.`);
    vendor(ctx, vendored);

    const event = EVENTS[mode];
    const { removed, index } = removeOurs(settings, (h) => isOurs(h, scope, vendored), event);
    settings.hooks ??= {};
    const hooks = settings.hooks as Json;
    const entries = (hooks[event] ??= []) as unknown[];
    entries.splice(index === -1 ? entries.length : index, 0, hookEntry(scope, mode, vendored));
    const backup = writeSettings(path, settings, true);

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
    checkContained(scope, path, ctx);
    const settings = readSettings(path);
    checkVendored(vendored);
    const lines: string[] = [];
    const { removed } = removeOurs(settings, (h) => isOurs(h, scope, vendored));
    if (removed > 0) {
      writeSettings(path, settings, false);
      lines.push(`Removed the pipefail hook from ${path}`);
    }
    // project and local settings share one copy: keep it while the other file still uses it
    const sibling = scope === "project" ? "local" : scope === "local" ? "project" : undefined;
    const other = sibling ? hookPaths(sibling, ctx).settings : undefined;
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
