import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const packageNames = ["shared", "provider-glm", "provider-acp", "core", "cli", "web"];
const recoveryRoot = path.resolve(root, ".recovery", "build-outputs");

await mkdir(recoveryRoot, { recursive: true });

for (const [index, packageName] of packageNames.entries()) {
  const output = path.resolve(root, "packages", packageName, "dist");
  const expectedParent = path.resolve(root, "packages", packageName);
  if (path.dirname(output) !== expectedParent) throw new Error(`Refusing to clean unexpected path: ${output}`);

  // Rename is a metadata-only, atomic detach. It keeps a damaged cloud-backed
  // entry from blocking a fresh build even when recursively reading/removing
  // that old entry returns EDEADLK/EAGAIN. Recovery is ignored by Git.
  const quarantined = path.resolve(
    recoveryRoot,
    `${packageName}-${process.pid}-${Date.now()}-${index}`,
  );
  try {
    await rename(output, quarantined);
  } catch (error) {
    if (error?.code === "ENOENT") continue;
    throw error;
  }
  try {
    await rm(quarantined, { recursive: true, force: true, maxRetries: 2 });
  } catch (error) {
    console.warn(
      `Quarantined an unreadable build output at ${path.relative(root, quarantined)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

console.log("Removed package build outputs.");
