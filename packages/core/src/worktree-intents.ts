import type { Environment, Project } from "@ff/shared";
import {
  Store,
  WorktreeCreationIntentConflictError,
  type WorktreeCreationIntent,
  type WorktreeCreationIntentKey,
} from "./store.js";
import {
  compensatePlannedWorktree,
  materializePlannedWorktree,
  type PlannedWorktree,
  type WorktreeMaterializationOptions,
} from "./workspaces.js";

export interface WorktreeIntentReconciliationResult {
  processed: number;
  finalized: string[];
  compensated: string[];
  blocked: Array<{ environmentId: string; error: string }>;
}

export interface WorktreeIntentReconciliationOptions {
  limit?: number;
  materialization?: WorktreeMaterializationOptions;
}

export function worktreeCreationIntentKey(
  intent: WorktreeCreationIntent,
): WorktreeCreationIntentKey {
  return {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: intent.requestFingerprint,
  };
}

export function plannedWorktreeFromIntent(intent: WorktreeCreationIntent): PlannedWorktree {
  return {
    environment: intent.environment,
    expectedHead: intent.expectedHead,
  };
}

/**
 * Resume only a plan already committed to SQLite. This function deliberately
 * never derives a fresh id/path/branch, so retry after any Git checkpoint uses
 * the exact original identity.
 */
export async function materializeWorktreeCreationIntent(
  store: Store,
  project: Project,
  dataDir: string,
  supplied: WorktreeCreationIntent,
  options: WorktreeMaterializationOptions = {},
): Promise<{ intent: WorktreeCreationIntent; environment: Environment }> {
  const candidate: WorktreeCreationIntent = {
    ...supplied,
    state: "planned",
    compensationStartedAt: undefined,
    ownerId: undefined,
    error: undefined,
  };
  const { intent } = store.createOrGetWorktreeCreationIntent(candidate);
  const key = worktreeCreationIntentKey(intent);
  if (intent.environment.projectId !== project.id) {
    throw new WorktreeCreationIntentConflictError(
      "worktree_intent_payload_mismatch",
      "Worktree creation intent belongs to a different project",
    );
  }
  if (intent.state === "blocked" || intent.state === "compensated") {
    throw new WorktreeCreationIntentConflictError(
      "worktree_intent_state_conflict",
      `Worktree creation intent is ${intent.state}`,
    );
  }
  if (intent.compensationStartedAt) {
    throw new WorktreeCreationIntentConflictError(
      "worktree_intent_state_conflict",
      "Worktree creation intent is already being compensated",
    );
  }
  if (intent.state === "claimed") {
    // This verifies the exact persisted Environment identity without touching
    // a potentially active (and therefore legitimately dirty) worktree.
    store.markWorktreeCreationIntentEnvironmentReady(key);
    return { intent, environment: intent.environment };
  }
  const environment = await materializePlannedWorktree(
    store,
    project,
    dataDir,
    plannedWorktreeFromIntent(intent),
    options,
  );
  return {
    intent: store.markWorktreeCreationIntentEnvironmentReady(key),
    environment,
  };
}

function boundedRecoveryError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text || "Worktree recovery failed closed";
}

/**
 * Bounded startup sweep. Public environment intents are completed. Unowned
 * thread/child candidates are first reconstructed and strictly validated, then
 * safely compensated; owned candidates are never inspected as pristine or
 * removed because an agent may already have changed them.
 */
export async function reconcileWorktreeCreationIntents(
  store: Store,
  dataDir: string,
  options: WorktreeIntentReconciliationOptions = {},
): Promise<WorktreeIntentReconciliationResult> {
  const intents = store.listRecoverableWorktreeCreationIntents(options.limit ?? 100);
  const result: WorktreeIntentReconciliationResult = {
    processed: 0,
    finalized: [],
    compensated: [],
    blocked: [],
  };
  for (const intent of intents) {
    result.processed += 1;
    const key = worktreeCreationIntentKey(intent);
    try {
      const project = store.getProject(intent.environment.projectId);
      if (!project) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          "Worktree intent project no longer exists",
        );
      }
      if (!intent.compensationStartedAt) {
        await materializeWorktreeCreationIntent(
          store,
          project,
          dataDir,
          intent,
          options.materialization,
        );
      }
      if (intent.scope === "environment") {
        if (intent.compensationStartedAt) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_state_conflict",
            "A public environment intent cannot finalize after compensation started",
          );
        }
        store.finalizeEnvironmentWorktreeIntent(key, intent.clientRequestId);
        result.finalized.push(intent.environment.id);
        continue;
      }

      await compensatePlannedWorktree(store, project, dataDir, plannedWorktreeFromIntent(intent));
      store.compensateWorktreeCreationIntent(key, "Recovered unowned worktree creation intent");
      result.compensated.push(intent.environment.id);
    } catch (error) {
      const message = boundedRecoveryError(error);
      try {
        store.blockWorktreeCreationIntent(key, message);
      } catch (blockError) {
        const latest = store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey);
        if (latest?.state === "claimed") {
          result.finalized.push(intent.environment.id);
          continue;
        }
        result.blocked.push({
          environmentId: intent.environment.id,
          error: `${message}; could not persist blocked state: ${boundedRecoveryError(blockError)}`,
        });
        continue;
      }
      result.blocked.push({ environmentId: intent.environment.id, error: message });
    }
  }
  return result;
}
