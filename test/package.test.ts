import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { REPO } from "./helpers.js";

const sources = readdirSync(join(REPO, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));

test("there are no runtime dependencies", () => {
  const manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) expect(manifest[field]).toBeUndefined();
});

test.each(sources)("src/%s stays local", (file) => {
  const text = readFileSync(join(REPO, "src", file), "utf8");
  for (const [, a, b] of text.matchAll(/^(?:import|export|\})[^"\n]*\bfrom "([^"]+)"|\bimport\("([^"]+)"/gm)) expect(a ?? b).toMatch(/^(node:|\.\.?\/)/);
  // The SVG namespace is an identifier, not an address that is ever contacted.
  const code = text.replace('xmlns="http://www.w3.org/2000/svg"', "");
  expect(code).not.toMatch(/\b(fetch|https?|net|child_process)\b/);
});
