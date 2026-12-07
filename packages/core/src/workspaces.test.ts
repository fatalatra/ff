import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { API_LIMITS, EMPTY_USAGE, newId, nowIso, type Project, type Thread } from "@ff/shared";
import { Store } from "./store.js";
import {
  assertDirectory,
  boundGitDiff,
  compensatePlannedWorktree,
  createWorktree,
  gitDiff,
  gitReviewDiff,
  GIT_DIFF_RESPONSE_TARGET_BYTES,
  GIT_DIFF_TRUNCATION_MARKER,
  materializePlannedWorktree,
  plannedWorktree,
  readContainedInstructions,
  setInstructionReadSecurityHookForTests,
  type WorktreeMaterializationCheckpoint,
  WorkspaceInputError,
} from "./workspaces.js";

const execFileAsync = promisify(execFile);

test("bounds an over-8-MiB diff by encoded JSON bytes with an explicit marker", () => {
  const huge = "line with a quote \" and newline\n".repeat(300_000);
  assert.ok(Buffer.byteLength(huge, "utf8") > API_LIMITS.responseBodyBytes);

  const result = boundGitDiff(huge);
  assert.equal(result.truncated, true);
  assert.ok(result.diff.endsWith(GIT_DIFF_TRUNCATION_MARKER));
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= GIT_DIFF_RESPONSE_TARGET_BYTES);
  const worstCaseEncodedPath = `/tmp/${"\0".repeat(API_LIMITS.pathChars)}`;
  assert.ok(Buffer.byteLength(JSON.stringify({ ...result, path: worstCaseEncodedPath }), "utf8") <= API_LIMITS.responseBodyBytes);

  const ordinary = "diff --git a/a.txt b/a.txt\n+unchanged transport contract\n";
  assert.deepEqual(boundGitDiff(ordinary), { diff: ordinary, truncated: false });

  const oneEmojiBudget = Buffer.byteLength(JSON.stringify({
    diff: `🙂${GIT_DIFF_TRUNCATION_MARKER}`,
    truncated: true,
  }), "utf8");
  const unicode = boundGitDiff("🙂🙂", true, oneEmojiBudget);
  assert.equal(unicode.diff, `🙂${GIT_DIFF_TRUNCATION_MARKER}`);
  assert.doesNotMatch(unicode.diff, /�/u);
});

test("git diff renders tracked and untracked content and bounds command overflow", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-git-diff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await execFileAsync("git", ["init"], { cwd: directory });
  await writeFile(resolve(directory, "tracked.txt"), "before\n");
  await execFileAsync("git", ["add", "tracked.txt"], { cwd: directory });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "initial"],
    { cwd: directory },
  );
  await writeFile(resolve(directory, "tracked.txt"), `after\n${"changed line\n".repeat(500)}`);
  await writeFile(resolve(directory, "new.txt"), "untracked\n");

  const ordinary = await gitDiff(directory);
  assert.equal(ordinary.truncated, false);
  assert.match(ordinary.diff, /-before/u);
  assert.match(ordinary.diff, /\+after/u);
  assert.match(ordinary.diff, /diff --git a\/new\.txt b\/new\.txt/u);
  assert.match(ordinary.diff, /new file mode 100644/u);
  assert.match(ordinary.diff, /\+untracked/u);

  const smallBudget = Buffer.byteLength(JSON.stringify({
    diff: `diff --git a/tracked.txt b/tracked.txt\n${GIT_DIFF_TRUNCATION_MARKER}`,
    truncated: true,
  }), "utf8");
  const bounded = await gitDiff(directory, smallBudget);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.diff.endsWith(GIT_DIFF_TRUNCATION_MARKER));
  assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") <= smallBudget);
});

test("git diff safely renders unusual UTF-8 names, symlinks and binary untracked files", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-git-diff-untracked-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await execFileAsync("git", ["init"], { cwd: directory });
  await writeFile(resolve(directory, "tracked.txt"), "tracked\n");
  await execFileAsync("git", ["add", "tracked.txt"], { cwd: directory });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "initial"],
    { cwd: directory },
  );

  const unusualName = "--опасный\tфайл\n$(touch FF_GIT_DIFF_INJECTED).txt";
  await writeFile(resolve(directory, unusualName), "новая строка 🙂\n");
  await writeFile(resolve(directory, "asset.bin"), Buffer.from([0, 1, 2, 3, 255]));
  await writeFile(resolve(directory, ".gitignore"), "ignored.log\n");
  await writeFile(resolve(directory, "ignored.log"), "must stay out of the review\n");
  await symlink("tracked.txt", resolve(directory, "new-link"));

  const result = await gitDiff(directory);
  assert.equal(result.truncated, false);
  assert.match(result.diff, /new file mode 100644/u);
  assert.match(result.diff, /new file mode 120000/u);
  assert.match(result.diff, /Binary files \/dev\/null and b\/asset\.bin differ/u);
  assert.match(result.diff, /--опасный\\tфайл\\n\$\(touch FF_GIT_DIFF_INJECTED\)\.txt/u);
  assert.match(result.diff, /\+новая строка 🙂/u);
  assert.match(result.diff, /\+tracked\.txt/u);
  assert.doesNotMatch(result.diff, /must stay out of the review/u);
  await assert.rejects(access(resolve(directory, "FF_GIT_DIFF_INJECTED")));
  const { stdout: stagedAfterReview } = await execFileAsync(
    "git",
    ["diff", "--cached", "--name-only"],
    { cwd: directory },
  );
  assert.equal(stagedAfterReview, "");
});

test("git diff truncates large untracked UTF-8 content within the shared JSON budget", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-git-diff-untracked-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await execFileAsync("git", ["init"], { cwd: directory });
  await writeFile(resolve(directory, "large.txt"), "🙂 line\n".repeat(20_000));

  const budget = 2 * 1024;
  const result = await gitDiff(directory, budget);
  assert.equal(result.truncated, true);
  assert.ok(result.diff.endsWith(GIT_DIFF_TRUNCATION_MARKER));
  assert.doesNotMatch(result.diff, /�/u);
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= budget);
});

test("review diff separates last-turn, unstaged, staged and branch scopes without mutating Git", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-git-review-scopes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await execFileAsync("git", ["init"], { cwd: directory });
  await Promise.all([
    writeFile(resolve(directory, "branch.txt"), "branch before\n"),
    writeFile(resolve(directory, "unstaged.txt"), "unstaged before\n"),
    writeFile(resolve(directory, "staged.txt"), "staged before\n"),
    writeFile(resolve(directory, "other.txt"), "other before\n"),
  ]);
  await execFileAsync("git", ["add", "."], { cwd: directory });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "base"],
    { cwd: directory },
  );
  const { stdout: baseStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: directory });
  const baseRevision = baseStdout.trim();

  await writeFile(resolve(directory, "branch.txt"), "branch after\n");
  await execFileAsync("git", ["add", "branch.txt"], { cwd: directory });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "branch change"],
    { cwd: directory },
  );
  await writeFile(resolve(directory, "unstaged.txt"), "unstaged after\n");
  await writeFile(resolve(directory, "staged.txt"), "staged after\n".repeat(400));
  await writeFile(resolve(directory, "new.txt"), "new untracked\n");
  await writeFile(resolve(directory, "other.txt"), "other after\n");
  await execFileAsync("git", ["add", "staged.txt"], { cwd: directory });

  const unstaged = await gitReviewDiff(directory, { scope: "unstaged" });
  assert.equal(unstaged.availability, "available");
  assert.match(unstaged.diff, /diff --git a\/unstaged\.txt b\/unstaged\.txt/u);
  assert.match(unstaged.diff, /diff --git a\/new\.txt b\/new\.txt/u);
  assert.doesNotMatch(unstaged.diff, /(?:^|\/)staged\.txt/u);
  assert.doesNotMatch(unstaged.diff, /branch\.txt/u);

  const staged = await gitReviewDiff(directory, { scope: "staged" });
  assert.equal(staged.availability, "available");
  assert.match(staged.diff, /diff --git a\/staged\.txt b\/staged\.txt/u);
  assert.doesNotMatch(staged.diff, /unstaged\.txt/u);
  assert.doesNotMatch(staged.diff, /new\.txt/u);

  const branch = await gitReviewDiff(directory, { scope: "branch", branchBaseRevision: baseRevision });
  assert.equal(branch.availability, "available");
  assert.equal(branch.baseRevision, baseRevision);
  assert.match(branch.diff, /diff --git a\/branch\.txt b\/branch\.txt/u);
  assert.doesNotMatch(branch.diff, /staged\.txt/u);
  assert.doesNotMatch(branch.diff, /unstaged\.txt/u);

  const lastTurn = await gitReviewDiff(directory, {
    scope: "last_turn",
    paths: [resolve(directory, "unstaged.txt"), "new.txt", resolve(directory, "..", "outside.txt")],
  });
  assert.equal(lastTurn.availability, "best_effort");
  assert.match(lastTurn.diff, /unstaged\.txt/u);
  assert.match(lastTurn.diff, /new\.txt/u);
  assert.doesNotMatch(lastTurn.diff, /(?:^|\/)staged\.txt/u);
  assert.doesNotMatch(lastTurn.diff, /other\.txt/u);
  assert.deepEqual(
    await gitReviewDiff(directory, { scope: "last_turn", paths: [] }),
    { diff: "", truncated: false, availability: "unavailable" },
  );

  const tinyBudget = Buffer.byteLength(JSON.stringify({
    diff: `diff --git a/staged.txt b/staged.txt\n${GIT_DIFF_TRUNCATION_MARKER}`,
    truncated: true,
  }), "utf8");
  const bounded = await gitReviewDiff(directory, { scope: "staged" }, tinyBudget);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.diff.endsWith(GIT_DIFF_TRUNCATION_MARKER));
  assert.ok(Buffer.byteLength(JSON.stringify({ diff: bounded.diff, truncated: bounded.truncated }), "utf8") <= tinyBudget);

  const { stdout: stagedAfterReview } = await execFileAsync(
    "git",
    ["diff", "--cached", "--name-only"],
    { cwd: directory },
  );
  assert.equal(stagedAfterReview.trim(), "staged.txt");
});

test("canonicalizes directory aliases before project registration", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-canonical-workspace-"));
  const repository = resolve(directory, "repository");
  const alias = resolve(directory, "repository-alias");
  await mkdir(repository);
  await symlink(repository, alias, "dir");
  const store = new Store(resolve(directory, "test.db"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const direct = await assertDirectory(repository);
  const throughAlias = await assertDirectory(alias);
  assert.equal(throughAlias, direct);

  const timestamp = nowIso();
  store.createProject({
    id: newId.project(),
    name: "Direct",
    path: direct,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  assert.throws(() => store.createProject({
    id: newId.project(),
    name: "Alias",
    path: throughAlias,
    createdAt: timestamp,
    updatedAt: timestamp,
  }), /UNIQUE/u);
});

test("reads only bounded regular instruction files contained by their workspace", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-instructions-"));
  const workspace = resolve(directory, "workspace");
  const outside = resolve(directory, "outside");
  await mkdir(resolve(workspace, ".ff"), { recursive: true });
  await mkdir(outside);
  t.after(() => rm(directory, { recursive: true, force: true }));

  await writeFile(resolve(workspace, ".ff", "AGENTS.md"), "  trusted instructions  \n");
  assert.equal(
    await readContainedInstructions(workspace, ".ff/AGENTS.md"),
    "  trusted instructions  \n",
  );
  assert.equal(await readContainedInstructions(workspace, ".ff/MISSING.md"), undefined);

  await writeFile(resolve(workspace, ".ff", "AGENTS.md"), "12345");
  await assert.rejects(
    readContainedInstructions(workspace, ".ff/AGENTS.md", 4),
    (error: unknown) => error instanceof WorkspaceInputError && /exceeds 4 bytes/u.test(error.message),
  );

  await rm(resolve(workspace, ".ff", "AGENTS.md"));
  await writeFile(resolve(outside, "AGENTS.md"), "outside instructions");
  await symlink(resolve(outside, "AGENTS.md"), resolve(workspace, ".ff", "AGENTS.md"));
  await assert.rejects(
    readContainedInstructions(workspace, ".ff/AGENTS.md"),
    (error: unknown) => error instanceof WorkspaceInputError && /symbolic link/u.test(error.message),
  );

  await rm(resolve(workspace, ".ff", "AGENTS.md"));
  await mkdir(resolve(workspace, ".ff", "AGENTS.md"));
  await assert.rejects(
    readContainedInstructions(workspace, ".ff/AGENTS.md"),
    (error: unknown) => error instanceof WorkspaceInputError && /not a regular file/u.test(error.message),
  );

  await rm(resolve(workspace, ".ff"), { recursive: true });
  await symlink(outside, resolve(workspace, ".ff"), "dir");
  await assert.rejects(
    readContainedInstructions(workspace, ".ff/AGENTS.md"),
    (error: unknown) => error instanceof WorkspaceInputError && /outside its root/u.test(error.message),
  );
});

test("instruction reads fail closed when an intermediate directory is swapped after open", {
  skip: process.platform === "win32" ? "renaming an open directory is not supported on Windows" : false,
}, async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-instructions-race-"));
  const workspace = resolve(directory, "workspace");
  const trustedDirectory = resolve(workspace, ".ff");
  const movedTrustedDirectory = resolve(workspace, ".ff-held-open");
  const outside = resolve(directory, "outside");
  await mkdir(trustedDirectory, { recursive: true });
  await mkdir(outside);
  await writeFile(resolve(trustedDirectory, "AGENTS.md"), "trusted instructions");
  await writeFile(resolve(outside, "AGENTS.md"), "OUTSIDE_SECRET_MUST_NOT_BE_READ");
  t.after(() => rm(directory, { recursive: true, force: true }));

  let swapped = false;
  const restoreHook = setInstructionReadSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "read_instructions:opened" || swapped) return;
    swapped = true;
    await rename(trustedDirectory, movedTrustedDirectory);
    await symlink(outside, trustedDirectory, "dir");
  });
  t.after(restoreHook);

  await assert.rejects(
    readContainedInstructions(workspace, ".ff/AGENTS.md"),
    (error: unknown) => error instanceof WorkspaceInputError
      && /changed during secure read/u.test(error.message),
  );
  assert.equal(swapped, true, "the deterministic test hook must exercise the open/read race window");
});

test("isolated worktrees reject project paths below the Git repository root", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-worktree-"));
  const repository = resolve(directory, "repository");
  const subdirectory = resolve(repository, "packages", "app");
  await mkdir(subdirectory, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: repository });
  const store = new Store(resolve(directory, "test.db"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(),
    name: "Nested project",
    path: subdirectory,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await assert.rejects(
    createWorktree(store, project, directory),
    /project path to be the Git repository root/,
  );
  assert.equal(store.listEnvironments(project.id).length, 0);
});

test("isolated worktrees require an initial commit", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-worktree-unborn-"));
  const repository = resolve(directory, "repository");
  await mkdir(repository, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: repository });
  const store = new Store(resolve(directory, "test.db"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(),
    name: "Unborn repository",
    path: repository,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await assert.rejects(
    createWorktree(store, project, directory),
    (error: unknown) =>
      error instanceof WorkspaceInputError && /initial commit/u.test(error.message),
  );
  assert.equal(store.listEnvironments(project.id).length, 0);
});

test("removes the worktree and branch when durable persistence fails", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-worktree-persist-failure-"));
  const repository = resolve(directory, "repository");
  await mkdir(repository, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: repository });
  await writeFile(resolve(repository, "README.md"), "fixture\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: repository });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "initial"],
    { cwd: repository },
  );
  const store = new Store(resolve(directory, "test.db"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(),
    name: "Persistence failure",
    path: repository,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.createProject(project);
  const originalCreateEnvironment = store.createEnvironment.bind(store);
  store.createEnvironment = () => {
    throw new Error("injected persistence failure");
  };

  await assert.rejects(
    createWorktree(store, project, directory, "ff/persist-failure"),
    /injected persistence failure/u,
  );
  store.createEnvironment = originalCreateEnvironment;

  const { stdout: worktrees } = await execFileAsync(
    "git",
    ["worktree", "list", "--porcelain"],
    { cwd: repository },
  );
  assert.equal(
    worktrees.split("\n").filter((line) => line.startsWith("worktree ")).length,
    1,
  );
  await assert.rejects(
    execFileAsync("git", ["show-ref", "--verify", "--quiet", "refs/heads/ff/persist-failure"], {
      cwd: repository,
    }),
  );
});

async function plannedWorktreeFixture(t: TestContext, suffix: string) {
  const directory = await mkdtemp(resolve(tmpdir(), `ff-planned-worktree-${suffix}-`));
  const repository = resolve(directory, "repository");
  await mkdir(repository, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: repository });
  await writeFile(resolve(repository, "README.md"), "fixture\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: repository });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "initial"],
    { cwd: repository },
  );
  const store = new Store(resolve(directory, "test.db"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(),
    name: "Planned worktree",
    path: repository,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.createProject(project);
  const dataDir = await assertDirectory(directory);
  const id = newId.environment();
  const path = resolve(dataDir, "worktrees", project.id, id);
  const plan = await plannedWorktree(project, dataDir, {
    id,
    branch: `ff/planned-${suffix}`,
    path,
    createdAt: timestamp,
  });
  return { directory, dataDir, repository, store, project, path, plan };
}

async function worktreeCount(repository: string): Promise<number> {
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repository });
  return stdout.split("\n").filter((line) => line.startsWith("worktree ")).length;
}

for (const fault of ["before_git", "after_git", "before_persist", "after_persist"] as const satisfies readonly WorktreeMaterializationCheckpoint[]) {
  test(`planned worktree resumes idempotently after ${fault}`, async (t) => {
    const fixture = await plannedWorktreeFixture(t, fault.replaceAll("_", "-"));
    let injected = false;
    await assert.rejects(
      materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan, {
        checkpoint(checkpoint) {
          if (checkpoint !== fault || injected) return;
          injected = true;
          throw new Error(`injected ${fault} crash`);
        },
      }),
      new RegExp(`injected ${fault} crash`, "u"),
    );
    assert.equal(injected, true);

    const gitWasMaterialized = fault !== "before_git";
    const environmentWasPersisted = fault === "after_persist";
    assert.equal(await worktreeCount(fixture.repository), gitWasMaterialized ? 2 : 1);
    assert.equal(Boolean(fixture.store.getEnvironment(fixture.plan.environment.id)), environmentWasPersisted);
    if (gitWasMaterialized) await access(fixture.path);
    else await assert.rejects(access(fixture.path));

    let retryContext: { resumedGitWorktree: boolean; environmentAlreadyPersisted: boolean } | undefined;
    const environment = await materializePlannedWorktree(
      fixture.store,
      fixture.project,
      fixture.dataDir,
      fixture.plan,
      {
        checkpoint(checkpoint, context) {
          if (checkpoint === "before_git") retryContext = context;
        },
      },
    );
    assert.deepEqual(environment, fixture.plan.environment);
    assert.equal(retryContext?.resumedGitWorktree, gitWasMaterialized);
    assert.equal(retryContext?.environmentAlreadyPersisted, environmentWasPersisted);
    assert.equal(await worktreeCount(fixture.repository), 2);
    assert.deepEqual(fixture.store.listEnvironments(fixture.project.id), [fixture.plan.environment]);
  });
}

test("planned worktree fails closed and preserves a conflicting exact path or HEAD", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "identity-conflict");
  await writeFile(resolve(fixture.repository, "later.txt"), "later commit\n");
  await execFileAsync("git", ["add", "later.txt"], { cwd: fixture.repository });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "later"],
    { cwd: fixture.repository },
  );
  await mkdir(resolve(fixture.path, ".."), { recursive: true });
  await execFileAsync(
    "git",
    ["worktree", "add", "-b", fixture.plan.environment.branch!, fixture.path, "HEAD"],
    { cwd: fixture.repository },
  );

  await assert.rejects(
    materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    (error: unknown) => error instanceof WorkspaceInputError && /different commit/u.test(error.message),
  );
  await access(fixture.path);
  assert.equal(await worktreeCount(fixture.repository), 2);
  assert.equal(fixture.store.getEnvironment(fixture.plan.environment.id), undefined);
});

test("persistence compensation revalidates pristine ownership and preserves user changes", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "dirty-compensation");
  const originalCreateEnvironment = fixture.store.createEnvironment.bind(fixture.store);
  fixture.store.createEnvironment = () => {
    throw new Error("injected persistence failure");
  };
  t.after(() => { fixture.store.createEnvironment = originalCreateEnvironment; });

  await assert.rejects(
    materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan, {
      async checkpoint(checkpoint) {
        if (checkpoint === "before_persist") {
          await writeFile(resolve(fixture.path, "USER-WORK.txt"), "must be preserved\n");
        }
      },
    }),
    /exact pristine candidate could not be compensated.*contains user changes/u,
  );
  await access(resolve(fixture.path, "USER-WORK.txt"));
  assert.equal(await worktreeCount(fixture.repository), 2);
  assert.equal(fixture.store.getEnvironment(fixture.plan.environment.id), undefined);
  const { stdout: branchHead } = await execFileAsync(
    "git",
    ["rev-parse", "--verify", `refs/heads/${fixture.plan.environment.branch!}^{commit}`],
    { cwd: fixture.repository },
  );
  assert.equal(branchHead.trim(), fixture.plan.expectedHead);
});

test("planned worktree compensation removes exact artifacts and is idempotent", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "compensate-success");
  await materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);

  assert.deepEqual(
    await compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    { worktreeRemoved: true, branchRemoved: true, environmentDeleted: true },
  );
  assert.equal(await worktreeCount(fixture.repository), 1);
  assert.equal(fixture.store.getEnvironment(fixture.plan.environment.id), undefined);
  await assert.rejects(access(fixture.path));
  await assert.rejects(execFileAsync(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/heads/${fixture.plan.environment.branch!}`],
    { cwd: fixture.repository },
  ));

  assert.deepEqual(
    await compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    { worktreeRemoved: false, branchRemoved: false, environmentDeleted: false },
  );
});

for (const partial of ["git-only", "branch-and-environment", "environment-only"] as const) {
  test(`planned worktree compensation resumes from ${partial} fault state`, async (t) => {
    const fixture = await plannedWorktreeFixture(t, `compensate-${partial}`);
    await materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);

    if (partial === "git-only") {
      assert.equal(fixture.store.deleteEnvironment(fixture.plan.environment.id), true);
    } else {
      await execFileAsync("git", ["worktree", "remove", fixture.path], { cwd: fixture.repository });
      if (partial === "environment-only") {
        await execFileAsync(
          "git",
          ["branch", "-D", "--", fixture.plan.environment.branch!],
          { cwd: fixture.repository },
        );
      }
    }

    await compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);
    assert.equal(await worktreeCount(fixture.repository), 1);
    assert.equal(fixture.store.getEnvironment(fixture.plan.environment.id), undefined);
    await assert.rejects(access(fixture.path));
    await assert.rejects(execFileAsync(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${fixture.plan.environment.branch!}`],
      { cwd: fixture.repository },
    ));
  });
}

test("planned worktree compensation preserves dirty artifacts and their environment", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "compensate-dirty");
  await materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);
  const userFile = resolve(fixture.path, "USER-WORK.txt");
  await writeFile(userFile, "must survive compensation\n");

  await assert.rejects(
    compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    (error: unknown) => error instanceof WorkspaceInputError && /user changes.*preserved/u.test(error.message),
  );
  await access(userFile);
  assert.equal(await worktreeCount(fixture.repository), 2);
  assert.deepEqual(fixture.store.getEnvironment(fixture.plan.environment.id), fixture.plan.environment);
  assert.equal(await branchExistsForTest(fixture.repository, fixture.plan.environment.branch!), true);
});

test("planned worktree compensation preserves a tampered branch-only state", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "compensate-branch-tamper");
  await materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);
  await execFileAsync("git", ["worktree", "remove", fixture.path], { cwd: fixture.repository });
  await writeFile(resolve(fixture.repository, "later.txt"), "later\n");
  await execFileAsync("git", ["add", "later.txt"], { cwd: fixture.repository });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff", "-c", "user.email=ff@example.invalid", "commit", "-m", "later"],
    { cwd: fixture.repository },
  );
  await execFileAsync(
    "git",
    ["branch", "-f", fixture.plan.environment.branch!, "HEAD"],
    { cwd: fixture.repository },
  );

  await assert.rejects(
    compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    (error: unknown) => error instanceof WorkspaceInputError && /branch changed.*preserved/u.test(error.message),
  );
  assert.deepEqual(fixture.store.getEnvironment(fixture.plan.environment.id), fixture.plan.environment);
  assert.equal(await branchExistsForTest(fixture.repository, fixture.plan.environment.branch!), true);
});

test("planned worktree compensation preserves an unregistered managed path", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "compensate-path-tamper");
  await materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);
  await execFileAsync("git", ["worktree", "remove", fixture.path], { cwd: fixture.repository });
  await mkdir(fixture.path, { recursive: true });
  const userFile = resolve(fixture.path, "UNREGISTERED.txt");
  await writeFile(userFile, "do not remove\n");

  await assert.rejects(
    compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    (error: unknown) => error instanceof WorkspaceInputError
      && /not registered by Git.*preserved/u.test(error.message),
  );
  await access(userFile);
  assert.deepEqual(fixture.store.getEnvironment(fixture.plan.environment.id), fixture.plan.environment);
  assert.equal(await branchExistsForTest(fixture.repository, fixture.plan.environment.branch!), true);
});

test("planned worktree compensation refuses an environment owned by a thread", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "compensate-owned");
  await materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);
  const timestamp = nowIso();
  const thread: Thread = {
    id: newId.thread(),
    projectId: fixture.project.id,
    environmentId: fixture.plan.environment.id,
    mode: "chat",
    title: "Owner",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    status: "idle",
    usage: { ...EMPTY_USAGE },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  fixture.store.createThread(thread);

  await assert.rejects(
    compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    (error: unknown) => error instanceof WorkspaceInputError && /owned by thread.*preserved/u.test(error.message),
  );
  assert.deepEqual(fixture.store.getEnvironment(fixture.plan.environment.id), fixture.plan.environment);
  assert.equal(await worktreeCount(fixture.repository), 2);
  assert.equal(await branchExistsForTest(fixture.repository, fixture.plan.environment.branch!), true);
});

test("planned worktree compensation recovers when environment deletion fails after Git cleanup", async (t) => {
  const fixture = await plannedWorktreeFixture(t, "compensate-store-fault");
  await materializePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan);
  const originalDeleteEnvironment = fixture.store.deleteEnvironment.bind(fixture.store);
  fixture.store.deleteEnvironment = () => {
    throw new Error("injected environment deletion failure");
  };

  await assert.rejects(
    compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    /injected environment deletion failure/u,
  );
  fixture.store.deleteEnvironment = originalDeleteEnvironment;
  assert.equal(await worktreeCount(fixture.repository), 1);
  assert.deepEqual(fixture.store.getEnvironment(fixture.plan.environment.id), fixture.plan.environment);

  assert.deepEqual(
    await compensatePlannedWorktree(fixture.store, fixture.project, fixture.dataDir, fixture.plan),
    { worktreeRemoved: false, branchRemoved: false, environmentDeleted: true },
  );
  assert.equal(fixture.store.getEnvironment(fixture.plan.environment.id), undefined);
});

async function branchExistsForTest(repository: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: repository,
    });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return false;
    throw error;
  }
}
