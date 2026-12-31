import { baseName, isAssignment, shellWords } from "./words.js";

export type CheckKind = "test" | "typecheck" | "lint" | "build";

export interface Classification {
  kind: CheckKind;
  tool: string;
}

const GROUPING = new Set(["do", "then", "else", "{", "("]);
const CONTROL = new Set(["if", "elif", "while", "until", "!"]);
/** Flags that print something, or keep watching, instead of checking once. */
const NOT_A_RUN = new Set([
  "--help", "--version", "-h", "-V", "--init", "--listTests", "--collect-only", "--co", "--listFiles", "--showConfig",
  "--print-config", "--list", "-list", "--dry-run", "--watch", "--watchAll",
]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PM_VALUE_FLAGS = new Set([
  "--filter", "-F", "-C", "--dir", "--prefix", "--cwd", "-w", "--workspace",
]);
const UV_VALUE_FLAGS = new Set([
  "--with", "--with-editable", "--with-requirements", "--extra", "--group", "--only-group", "--no-group",
  "--python", "-p", "--project", "--directory", "--package", "--env-file", "--from", "--index-url",
  "--index", "--config-file", "--cache-dir",
]);

/** Index of the first argument that is neither a flag nor the value of one. */
function skipFlags(args: string[], from: number, valueFlags: ReadonlySet<string>): number {
  let i = from;
  while (i < args.length && args[i]!.startsWith("-")) {
    if (args[i] === "--") return i + 1;
    i += valueFlags.has(args[i]!) ? 2 : 1;
  }
  return i;
}

/** Arguments that are not flags (or values of flags), up to `--`. */
function positionals(args: string[], valueFlags: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("-")) {
      if (valueFlags.has(a)) i++;
    } else out.push(a);
  }
  return out;
}

/** `vitest@latest` -> `vitest`, `@biomejs/biome@2` -> `@biomejs/biome`. */
const dropVersion = (word: string): string => word.replace(/(.)@[^@/]*$/, "$1");

function pmFlags(manager: string): ReadonlySet<string> {
  // In pnpm, `-w` is `--workspace-root` and takes no value.
  return manager === "pnpm" ? new Set([...PM_VALUE_FLAGS].filter((f) => f !== "-w")) : PM_VALUE_FLAGS;
}

/** Remove one wrapper from the head. Returns undefined when the head is not a wrapper. */
function unwrap(words: string[]): string[] | undefined {
  const head = baseName(words[0]!);
  const sub = words[1];
  const none: ReadonlySet<string> = new Set();
  const after = (from: number, values: ReadonlySet<string> = none): string[] =>
    words.slice(skipFlags(words, from, values));
  const packageRunner = (from: number, values: ReadonlySet<string>): string[] => {
    const rest = after(from, values);
    return rest.length > 0 ? [dropVersion(rest[0]!), ...rest.slice(1)] : rest;
  };
  switch (head) {
    case "command":
    case "exec":
    case "nohup":
      return words.slice(1);
    case "time":
      return after(1);
    case "nice":
      return after(1, new Set(["-n", "--adjustment"]));
    case "env": {
      let i = skipFlags(words, 1, new Set(["-u", "--unset", "-C", "--chdir"]));
      while (i < words.length && isAssignment(words[i]!)) i++;
      return words.slice(i);
    }
    case "timeout":
    case "gtimeout":
      return words.slice(skipFlags(words, 1, new Set(["-k", "--kill-after", "-s", "--signal"])) + 1);
    case "stdbuf":
      return after(1, new Set(["-i", "-o", "-e", "--input", "--output", "--error"]));
    case "caffeinate":
      return after(1, new Set(["-t", "-w"]));
    case "npx":
    case "pnpx":
    case "bunx":
      return packageRunner(1, new Set(["-p", "--package"]));
    case "uvx":
      return packageRunner(1, UV_VALUE_FLAGS);
    case "uv": {
      if (sub !== "run") return undefined;
      const module = words.findIndex((w) => w === "-m" || w === "--module");
      const start = skipFlags(words, 2, UV_VALUE_FLAGS);
      if (module !== -1 && module < start) return ["python", "-m", ...words.slice(module + 1)];
      return words.slice(start);
    }
    case "poetry":
    case "pipenv":
    case "pdm":
    case "hatch":
      return sub === "run" ? after(2) : undefined;
    case "bundle":
      return sub === "exec" ? after(2) : undefined;
    case "dotenv":
      return after(1, new Set(["-e", "-f", "-c", "-v"]));
    default: {
      if (!PACKAGE_MANAGERS.has(head)) return undefined;
      const i = skipFlags(words, 1, pmFlags(head));
      return ["exec", "dlx", "x"].includes(words[i] ?? "")
        ? packageRunner(i + 1, new Set(["-p", "--package"]))
        : undefined;
    }
  }
}

function scriptKind(name: string): CheckKind | undefined {
  if (name.endsWith(":watch")) return undefined;
  if (name === "t" || /^test(:.+)?$/.test(name)) return "test";
  if (name === "eslint" || /^lint(:.+)?$/.test(name)) return "lint";
  if (/^(type-check|check-types|tsc|types)$/.test(name) || /^typecheck(:.+)?$/.test(name)) return "typecheck";
  if (/^build(:.+)?$/.test(name)) return "build";
  return undefined;
}

/** The first recognised task name, labelled with the runner: `turbo run lint` -> `turbo lint`. */
function taskRun(runner: string, names: string[]): Classification | undefined {
  for (const name of names) {
    const kind = scriptKind(name);
    if (kind) return { kind, tool: `${runner} ${name === "t" ? "test" : name}` };
  }
  return undefined;
}

function packageScript(manager: string, args: string[]): Classification | undefined {
  const flags = pmFlags(manager);
  let i = skipFlags(args, 0, flags);
  if (manager === "yarn" && args[i] === "workspace") i = skipFlags(args, i + 2, flags);
  if (args[i] === "run" || args[i] === "run-script") i = skipFlags(args, i + 1, flags);
  const name = args[i] ?? "";
  const script = taskRun(manager, [name]);
  if (script || manager === "npm" || !PACKAGE_BINARIES.has(name)) return script;
  return match(name, args.slice(i + 1)); // pnpm, yarn and bun also run binaries by name
}

function nxTargets(args: string[]): string[] {
  const first = positionals(args)[0];
  if (first !== "run-many" && first !== "affected") return first === undefined ? [] : [first];
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const inline = /^(?:-t|--targets?)=(.+)$/.exec(args[i]!);
    if (inline) targets.push(...inline[1]!.split(","));
    else if (/^(-t|--targets?)$/.test(args[i]!)) {
      while (args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) targets.push(...args[++i]!.split(","));
    }
  }
  return targets;
}

/** `pnpm vitest run`, `yarn run jest` */
const PACKAGE_BINARIES = new Set([
  "vitest", "jest", "mocha", "playwright", "eslint", "biome", "tsc", "prettier", "oxlint",
]);

/** Tools that are a check whatever their arguments are. */
const ALWAYS: Record<string, CheckKind> = {
  vitest: "test", jest: "test", mocha: "test", ava: "test", pytest: "test", "py.test": "test",
  tox: "test", nox: "test", rspec: "test", phpunit: "test", ctest: "test", bats: "test",
  tsc: "typecheck", tsgo: "typecheck", "vue-tsc": "typecheck", mypy: "typecheck", pyright: "typecheck",
  eslint: "lint", oxlint: "lint", flake8: "lint", pylint: "lint", rubocop: "lint", shellcheck: "lint",
  stylelint: "lint", webpack: "build", rollup: "build", esbuild: "build",
};

/** Tools whose first positional argument decides. */
const SUBCOMMANDS: Record<string, Record<string, CheckKind>> = {
  playwright: { test: "test" },
  cypress: { run: "test" },
  deno: { test: "test" },
  go: { test: "test", vet: "lint", build: "build" },
  cargo: { test: "test", t: "test", check: "typecheck", c: "typecheck", clippy: "lint", build: "build", b: "build" },
  dotnet: { test: "test", build: "build" },
  rake: { test: "test" },
  rails: { test: "test" },
  mix: { test: "test" },
  swift: { test: "test", build: "build" },
  ty: { check: "typecheck" },
  biome: { check: "lint", lint: "lint", ci: "lint" },
  ruff: { check: "lint" },
  "golangci-lint": { run: "lint" },
  vite: { build: "build" },
  next: { build: "build" },
};
const CARGO_ALIASES: Record<string, string> = { t: "test", c: "check", b: "build" };
const SUBCOMMAND_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  go: new Set(["-C"]),
  cargo: new Set(["-C", "--config", "--color", "-Z"]),
};

const PYTHON = /^(?:python(?:\d+(?:\.\d+)?)?|py|\$\w+|\$\{\w+\})$/;
const PYTHON_MODULES = new Set(["pytest", "unittest", "tox", "nox", "mypy", "pyright", "flake8", "pylint", "ruff"]);
const NODE_VALUE_FLAGS = new Set(["--import", "-r", "--require", "--loader", "--experimental-loader", "-C", "--conditions"]);

function scriptFile(path: string): Classification | undefined {
  if (/^\/(?:usr|bin|sbin|opt)\//.test(path)) return undefined; // /usr/bin/test is not a test suite
  const m = /(?:^|\/)((?:scripts?|bin|tools)\/([^/]+))$/.exec(path);
  if (!m) return undefined;
  for (const part of m[2]!.split(/[-_.]/)) {
    const kind = /^(test|lint|typecheck|build)s?$/.exec(part)?.[1];
    if (kind) return { kind: kind as CheckKind, tool: m[1]! };
  }
  return undefined;
}

function pythonModule(args: string[]): string[] | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-m") return args.slice(i + 1);
    if (!a.startsWith("-")) return undefined; // a script file: what follows belongs to it
    if (a === "-W" || a === "-X") i++;
  }
  return undefined;
}

function match(headPath: string, args: string[]): Classification | undefined {
  const head = baseName(headPath);

  if (PYTHON.test(head)) {
    const module = pythonModule(args);
    if (!module || !PYTHON_MODULES.has(module[0] ?? "")) return undefined;
    if (module[0] === "unittest") return { kind: "test", tool: "unittest" };
    return match(module[0]!, module.slice(1));
  }
  if (PACKAGE_MANAGERS.has(head)) return packageScript(head, args);

  const always = Object.hasOwn(ALWAYS, head) ? ALWAYS[head] : undefined;
  if (always) {
    if (head === "vitest" && (args[0] === "init" || args[0] === "list")) return undefined;
    if (head === "webpack" && args[0] === "serve") return undefined;
    if (always === "typecheck" && args[0] === "-v") return undefined;
    return { kind: always, tool: head === "py.test" ? "pytest" : head };
  }

  switch (head) {
    case "turbo":
      return taskRun(head, positionals(args, new Set(["--filter", "-F", "--concurrency", "--cwd"])));
    case "nx":
      return taskRun(head, nxTargets(args));
    case "make":
    case "gmake":
      return taskRun("make", positionals(args, new Set(["-C", "-f", "-I", "--directory", "--file"])));
    case "just":
      return taskRun(head, positionals(args, new Set(["-f", "--justfile", "-d", "--working-directory"])).slice(0, 1));
    case "lerna": {
      const p = positionals(args, new Set(["--scope", "--ignore", "--concurrency"]));
      return p[0] === "run" ? taskRun(head, p.slice(1, 2)) : undefined;
    }
    case "node":
    case "tsx":
      for (let i = 0; i < args.length && args[i]!.startsWith("-"); i++) {
        if (args[i] === "--test") return { kind: "test", tool: "node --test" };
        if (NODE_VALUE_FLAGS.has(args[i]!)) i++;
      }
      return undefined;
    case "mvn":
    case "mvnw": {
      const goals = positionals(args, new Set(["-pl", "--projects", "-f", "--file", "-P", "-s", "-T"]));
      const test = goals.find((g) => g === "test" || g === "verify");
      const build = goals.find((g) => g === "package" || g === "compile");
      if (test) return { kind: "test", tool: `mvn ${test}` };
      return build ? { kind: "build", tool: `mvn ${build}` } : undefined;
    }
    case "gradle":
    case "gradlew": {
      const tasks = positionals(args, new Set(["-x", "--exclude-task", "-p", "--project-dir", "-b", "--tests"]));
      const task = tasks.map((t) => t.split(":").pop()!).find((t) => t === "test" || t === "build");
      return task ? { kind: task as CheckKind, tool: `gradle ${task}` } : undefined;
    }
    case "prettier":
      return args.includes("--check") || args.includes("-c") ? { kind: "lint", tool: head } : undefined;
  }

  const table = Object.hasOwn(SUBCOMMANDS, head) ? SUBCOMMANDS[head]! : undefined;
  if (table) {
    const pos = positionals(args, SUBCOMMAND_VALUE_FLAGS[head]).filter((p) => !p.startsWith("+"));
    const sub = pos[0] ?? "";
    if (head === "deno" && sub === "task") return taskRun("deno", pos.slice(1, 2));
    if (head === "cargo" && sub === "nextest") {
      return pos[1] === "run" ? { kind: "test", tool: "cargo nextest" } : undefined;
    }
    if (head === "cargo" && sub === "fmt") {
      return args.includes("--check") ? { kind: "lint", tool: "cargo fmt" } : undefined;
    }
    if (head === "ruff" && sub === "format") {
      return args.includes("--check") ? { kind: "lint", tool: "ruff format" } : undefined;
    }
    const kind = Object.hasOwn(table, sub) ? table[sub] : undefined;
    if (!kind) return undefined;
    if (["biome", "ruff", "golangci-lint", "ty", "playwright", "cypress"].includes(head)) return { kind, tool: head };
    return { kind, tool: `${head} ${head === "cargo" ? (CARGO_ALIASES[sub] ?? sub) : sub}` };
  }
  return scriptFile(headPath);
}

/** What kind of check a single simple command runs, or undefined when it is not one. */
export function classifySegment(text: string): Classification | undefined {
  let words = shellWords(text);
  while (words.length > 0 && [")", "}"].includes(words.at(-1)!)) words.pop();
  while (words.length > 0) {
    const head = words[0]!;
    if (CONTROL.has(head)) return undefined; // control flow consumes the status on purpose
    if (GROUPING.has(head) || isAssignment(head)) {
      words = words.slice(1);
      continue;
    }
    const inner = unwrap(words);
    if (!inner) break;
    words = inner;
  }
  if (words.length === 0) return undefined;
  const args = words.slice(1);
  if (args.some((a, i) => NOT_A_RUN.has(a) && !(a.startsWith("--watch") && args[i + 1] === "false"))) return undefined;
  const found = match(words[0]!, args);
  // `-w` is `--watch` for tsc, but names a workspace for npm.
  return found && /\b(?:tsc|tsgo)$/.test(found.tool) && args.includes("-w") ? undefined : found;
}
