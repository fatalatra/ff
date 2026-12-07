import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { previewRelativePath, previewWorkspaceFile, WorkspaceFilePreviewError } from "./workspace-file-preview.js";

async function withWorkspace(run: (root: string, outside: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(resolve(tmpdir(), "ff-file-preview-"));
  const outside = await mkdtemp(resolve(tmpdir(), "ff-file-preview-outside-"));
  try {
    await run(root, outside);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
}

function code(error: unknown): string | undefined {
  return error instanceof WorkspaceFilePreviewError ? error.code : undefined;
}

test("workspace preview returns a bounded UTF-8 regular-file snapshot", async () => {
  await withWorkspace(async (root) => {
    await mkdir(resolve(root, "src"));
    await writeFile(resolve(root, "src", "hello.ts"), "export const привет = 'мир';\n", "utf8");
    await writeFile(resolve(root, "src", "empty.ts"), "", "utf8");
    const preview = await previewWorkspaceFile(root, "src/hello.ts", 512 * 1024);
    assert.deepEqual(preview, {
      path: "src/hello.ts",
      content: "export const привет = 'мир';\n",
      byteLength: Buffer.byteLength("export const привет = 'мир';\n", "utf8"),
    });
    assert.deepEqual(await previewWorkspaceFile(root, "src/empty.ts", 512 * 1024), {
      path: "src/empty.ts",
      content: "",
      byteLength: 0,
    });
  });
});

test("workspace preview rejects ambiguous, absolute, and traversal file paths", () => {
  for (const value of ["", "/etc/passwd", "../secret", "src/../secret", "src\\secret", "src//secret", "src/\0secret"]) {
    assert.throws(() => previewRelativePath(value), (error: unknown) => code(error) === "invalid_preview_path");
  }
});

test("workspace preview fails closed for outside symlinks, directories, binary, and oversized files", async () => {
  await withWorkspace(async (root, outside) => {
    await writeFile(resolve(outside, "secret.txt"), "not for preview", "utf8");
    await symlink(resolve(outside, "secret.txt"), resolve(root, "outside-link"));
    await mkdir(resolve(root, "directory"));
    await writeFile(resolve(root, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(resolve(root, "large.txt"), "x".repeat(33), "utf8");

    await assert.rejects(
      () => previewWorkspaceFile(root, "outside-link", 64),
      (error: unknown) => code(error) === "file_outside_environment",
    );
    await assert.rejects(
      () => previewWorkspaceFile(root, "directory", 64),
      (error: unknown) => code(error) === "file_not_regular",
    );
    await assert.rejects(
      () => previewWorkspaceFile(root, "binary.bin", 64),
      (error: unknown) => code(error) === "file_binary",
    );
    await assert.rejects(
      () => previewWorkspaceFile(root, "large.txt", 32),
      (error: unknown) => code(error) === "file_too_large",
    );
  });
});

test("workspace preview rejects invalid UTF-8 rather than replacing bytes", async () => {
  await withWorkspace(async (root) => {
    await writeFile(resolve(root, "invalid.txt"), Buffer.from([0xc3, 0x28]));
    await assert.rejects(
      () => previewWorkspaceFile(root, "invalid.txt", 64),
      (error: unknown) => code(error) === "file_binary",
    );
  });
});
