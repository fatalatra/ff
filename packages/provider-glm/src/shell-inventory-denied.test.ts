import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Keep this test in its own default-isolated Node test process. Importing tools
// only after replacing execFile lets the real shell cleanup see deterministic
// inventory denial without adding a bypass or a test hook to production code.
test("run_shell fails closed and poisons the GLM workspace when inventory is denied", {
  skip: process.platform === "win32" ? "POSIX process inventory semantics" : false,
}, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ff-glm-inventory-denied-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const originalExecFile = childProcess.execFile;
  let deniedScans = 0;
  childProcess.execFile = ((...args: Parameters<typeof childProcess.execFile>) => {
    if (args[0] === "/bin/ps") {
      deniedScans++;
      throw Object.assign(new Error("process inventory denied by test policy"), { code: "EPERM" });
    }
    return Reflect.apply(originalExecFile, childProcess, args);
  }) as typeof childProcess.execFile;
  syncBuiltinESMExports();

  try {
    const { executeTool, ShellProcessOwnershipError } = await import("./tools.js");
    await assert.rejects(
      executeTool(
        "run_shell",
        { command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('done')"` },
        cwd,
        new AbortController().signal,
      ),
      (error: unknown) =>
        error instanceof ShellProcessOwnershipError &&
        error.code === "GLM_SHELL_PROCESS_OWNERSHIP_LOST" &&
        /inventory could not be verified/u.test(error.message),
    );
    assert.ok(deniedScans > 0, "the denial must reach the actual shell cleanup path");
    await assert.rejects(
      executeTool(
        "write_file",
        { path: "must-not-be-written.txt", content: "blocked" },
        cwd,
        new AbortController().signal,
      ),
      (error: unknown) => error instanceof ShellProcessOwnershipError,
    );
    await assert.rejects(access(path.join(cwd, "must-not-be-written.txt")));
  } finally {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
  }
});
