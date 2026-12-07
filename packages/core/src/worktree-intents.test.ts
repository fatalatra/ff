import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { EMPTY_USAGE, newId, nowIso, type Project, type Thread } from "@ff/shared";
import { Store, type WorktreeCreationIntent } from "./store.js";
import {
  materializeWorktreeCreationIntent,
  reconcileWorktreeCreationIntents,
} from "./worktree-intents.js";
import { assertDirectory, plannedWorktree } from "./workspaces.js";

const execFileAsync = promisify(execFile);

async function fixture(t: TestContext, suffix: string) {
  const directory = await mkdtemp(resolve(tmpdir(), `ff-worktree-intent-${suffix}-`));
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
    id: newId.project(), name: "Intent reconciliation", path: repository,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  const dataDir = await assertDirectory(directory);
  const id = newId.environment();
  const plan = await plannedWorktree(project, dataDir, {
    id,
    branch: `ff/intent-${suffix}`,
    path: resolve(dataDir, "worktrees", project.id, id),
    createdAt: timestamp,
  });
  return { store, project, dataDir, repository, plan };
}

function intentFor(
  scope: WorktreeCreationIntent["scope"],
  scopeId: string,
  requestKey: string,
  plan: Awaited<ReturnType<typeof plannedWorktree>>,
  clientRequestId?: string,
): WorktreeCreationIntent {
  return {
    scope,
    scopeId,
    requestKey,
    ...(clientRequestId ? { clientRequestId } : {}),
    requestFingerprint: "a".repeat(64),
    environment: plan.environment,
    expectedHead: plan.expectedHead,
    state: "planned",
  };
}

async function worktreeCount(repository: string): Promise<number> {
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repository });
  return stdout.split("\n").filter((line) => line.startsWith("worktree ")).length;
}

test("materialization resumes the same committed intent after a post-Git crash", async (t) => {
  const setup = await fixture(t, "resume");
  const intent = intentFor("thread", "thread-scope", "request", setup.plan, "client-request");
  setup.store.createOrGetWorktreeCreationIntent(intent);
  let crashed = false;
  await assert.rejects(
    materializeWorktreeCreationIntent(setup.store, setup.project, setup.dataDir, intent, {
      checkpoint(name) {
        if (name === "after_git" && !crashed) {
          crashed = true;
          throw new Error("injected post-Git crash");
        }
      },
    }),
    /injected post-Git crash/u,
  );
  assert.equal(crashed, true);
  assert.equal(await worktreeCount(setup.repository), 2);
  assert.equal(setup.store.getEnvironment(intent.environment.id), undefined);
  assert.equal(setup.store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey)?.state, "planned");

  const recovered = await materializeWorktreeCreationIntent(
    setup.store,
    setup.project,
    setup.dataDir,
    intent,
  );
  assert.deepEqual(recovered.environment, intent.environment);
  assert.equal(recovered.intent.state, "environment_ready");
  assert.equal(await worktreeCount(setup.repository), 2);
});

test("startup reconciliation finalizes an exact public environment intent", async (t) => {
  const setup = await fixture(t, "environment");
  const intent = intentFor(
    "environment",
    setup.project.id,
    "environment-request",
    setup.plan,
    "environment-client-request",
  );
  setup.store.createOrGetWorktreeCreationIntent(intent);

  const result = await reconcileWorktreeCreationIntents(setup.store, setup.dataDir);
  assert.deepEqual(result, {
    processed: 1,
    finalized: [intent.environment.id],
    compensated: [],
    blocked: [],
  });
  assert.equal(setup.store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey)?.state, "claimed");
  assert.equal(
    setup.store.getCreatedEnvironmentRequest(setup.project.id, intent.clientRequestId!)?.requestFingerprint,
    intent.requestFingerprint,
  );
  assert.equal(await worktreeCount(setup.repository), 2);
});

test("startup reconciliation compensates an unowned thread worktree", async (t) => {
  const setup = await fixture(t, "compensate");
  const intent = intentFor("thread", "thread-scope", "thread-request", setup.plan);
  setup.store.createOrGetWorktreeCreationIntent(intent);

  const result = await reconcileWorktreeCreationIntents(setup.store, setup.dataDir);
  assert.deepEqual(result, {
    processed: 1,
    finalized: [],
    compensated: [intent.environment.id],
    blocked: [],
  });
  assert.equal(setup.store.getEnvironment(intent.environment.id), undefined);
  assert.equal(setup.store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey)?.state, "compensated");
  assert.equal(await worktreeCount(setup.repository), 1);
});

test("startup reconciliation preserves and blocks a candidate changed before compensation", async (t) => {
  const setup = await fixture(t, "dirty");
  const intent = intentFor("child", "chief-id", "tool-call-id", setup.plan);
  setup.store.createOrGetWorktreeCreationIntent(intent);
  const userFile = resolve(intent.environment.path, "USER-WORK.txt");

  const result = await reconcileWorktreeCreationIntents(setup.store, setup.dataDir, {
    materialization: {
      async checkpoint(name) {
        if (name === "after_persist") await writeFile(userFile, "preserve me\n");
      },
    },
  });
  assert.equal(result.processed, 1);
  assert.deepEqual(result.finalized, []);
  assert.deepEqual(result.compensated, []);
  assert.equal(result.blocked.length, 1);
  assert.match(result.blocked[0]!.error, /user changes|preserved|pristine/iu);
  assert.equal(setup.store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey)?.state, "blocked");
  await access(userFile);
  assert.equal(await worktreeCount(setup.repository), 2);
});

test("startup reconciliation never adopts an unrelated thread as an intent owner", async (t) => {
  const setup = await fixture(t, "foreign-owner");
  const intent = intentFor("thread", setup.project.id, "thread-request", setup.plan, "client-request");
  setup.store.createOrGetWorktreeCreationIntent(intent);
  await materializeWorktreeCreationIntent(setup.store, setup.project, setup.dataDir, intent);

  // Recreate the legacy/interrupted state that the admission barrier now
  // prevents: a thread exists on an environment whose intent is unclaimed.
  setup.store.db.prepare(`
    UPDATE worktree_creation_intents SET state = 'claimed', owner_id = 'legacy-bypass'
    WHERE scope = ? AND scope_id = ? AND request_key = ?
  `).run(intent.scope, intent.scopeId, intent.requestKey);
  const foreign: Thread = {
    id: newId.thread(),
    projectId: setup.project.id,
    environmentId: intent.environment.id,
    mode: "chat",
    title: "Unrelated legacy owner",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "read_only",
    reasoningEffort: "default",
    status: "idle",
    usage: EMPTY_USAGE,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  setup.store.createThread(foreign);
  setup.store.db.prepare(`
    UPDATE worktree_creation_intents SET state = 'environment_ready', owner_id = NULL
    WHERE scope = ? AND scope_id = ? AND request_key = ?
  `).run(intent.scope, intent.scopeId, intent.requestKey);

  const result = await reconcileWorktreeCreationIntents(setup.store, setup.dataDir);
  assert.equal(result.processed, 1);
  assert.deepEqual(result.finalized, []);
  assert.deepEqual(result.compensated, []);
  assert.equal(result.blocked.length, 1);
  assert.match(result.blocked[0]!.error, /owned by thread|preserved/iu);
  assert.equal(
    setup.store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey)?.state,
    "blocked",
  );
  assert.equal(setup.store.getThread(foreign.id)?.id, foreign.id);
  await access(intent.environment.path);
  assert.equal(await worktreeCount(setup.repository), 2);
});
