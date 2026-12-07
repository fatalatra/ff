import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { appearanceRootState } from "./appearance.js";

test("CSS custom properties have a theme definition, runtime value, or explicit fallback", () => {
  const directory = new URL("./", import.meta.url);
  const sheets = readdirSync(directory)
    .filter((name) => name.endsWith(".css"))
    .map((name) => ({
      name,
      // Commented-out examples must not disguise an undefined theme token.
      source: readFileSync(new URL(name, directory), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""),
    }));
  const defined = new Set(Object.keys(appearanceRootState({}).variables));
  for (const { source } of sheets) {
    for (const match of source.matchAll(/(--[\w-]+)\s*:/g)) defined.add(match[1]!);
  }
  const unresolved: string[] = [];
  for (const { name, source } of sheets) {
    for (const match of source.matchAll(/var\(\s*(--[\w-]+)\s*([,)])/g)) {
      if (match[2] === ")" && !defined.has(match[1]!)) unresolved.push(`${name}: ${match[1]}`);
    }
  }
  assert.deepEqual(unresolved, [], "Undefined properties silently invalidate declarations, including error colors.");
});
