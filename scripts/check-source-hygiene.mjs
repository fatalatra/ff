import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const ignoredDirectories = new Set([".git", ".recovery", "dist", "node_modules"]);
const backupSourceName = /(?:^|\s)(?:copy|backup|old|\d+)\.(?:css|js|jsx|ts|tsx)$/iu;
const violations = [];

async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await visit(absolute);
      continue;
    }
    if (backupSourceName.test(entry.name)) violations.push(path.relative(root, absolute));
  }
}

await visit(path.join(root, "packages"));

const protocolSource = await readFile(path.join(root, "packages/shared/src/protocol.ts"), "utf8");
const viteSource = await readFile(path.join(root, "packages/web/vite.config.ts"), "utf8");
if (!/DEFAULT_PORT\s*=\s*45991\b/u.test(protocolSource)) {
  violations.push("packages/shared/src/protocol.ts must keep the independent core default port 45991");
}
if (!/FF_WEB_PORT[^\n]+45992/u.test(viteSource) || /\b5173\b/u.test(viteSource)) {
  violations.push("packages/web/vite.config.ts must use strict independent default port 45992");
}
if (!/allowedHosts:\s*\["localhost"\]/u.test(viteSource)) {
  violations.push("The development UI must only trust local hostnames; remote tunnels are not part of ff");
}
// A development editor must never become a runtime dependency of the product.
const packageDirectories = (await readdir(path.join(root, "packages"), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => path.join(root, "packages", entry.name));
for (const directory of [root, ...packageDirectories]) {
  const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies });
  if (dependencies.some((name) => /^(?:@(?:bb|big-brother|get-bb)\/|bb$)/u.test(name))) {
    violations.push(`${path.relative(root, directory) || "."} must not depend on an external IDE runtime`);
  }
}
for (const reservedPort of ["38886", "38887", "9703", "8770", "53280", "53281", "53282"]) {
  if (protocolSource.includes(reservedPort) || viteSource.includes(reservedPort)) {
    violations.push(`runtime defaults must not reference reserved port ${reservedPort}`);
  }
}

if (violations.length > 0) {
  console.error("Backup/duplicate source files are not allowed in package source trees:");
  for (const violation of violations) console.error(`- ${violation}`);
  process.exitCode = 1;
} else {
  console.log("Source hygiene check passed.");
}
