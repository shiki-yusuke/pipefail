import { readFileSync } from "node:fs";

// `../package.json` exists next to both `dist/` in the package and the vendored copy.
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
