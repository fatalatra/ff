import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { createProviders } from "./providers.js";
import { FfServer } from "./server.js";
import { Store } from "./store.js";
import { SystemCredentialStore } from "./credential-store.js";

export { loadConfig } from "./config.js";
export { FfServer } from "./server.js";
export { Store, WorktreeCreationIntentConflictError } from "./store.js";
export type {
  WorktreeChildFinalization,
  WorktreeCreationIntent,
  WorktreeCreationIntentClaim,
  WorktreeCreationIntentKey,
  WorktreeEnvironmentFinalization,
  WorktreeThreadFinalization,
} from "./store.js";
export {
  materializeWorktreeCreationIntent,
  plannedWorktreeFromIntent,
  reconcileWorktreeCreationIntents,
  worktreeCreationIntentKey,
} from "./worktree-intents.js";
export type {
  WorktreeIntentReconciliationOptions,
  WorktreeIntentReconciliationResult,
} from "./worktree-intents.js";
export { createNativeSystemActions, SystemActionError } from "./system-actions.js";
export type { SystemActions } from "./system-actions.js";

/**
 * Start the user daemon, not a read-only status probe: opening Store acquires
 * its lease, and RunManager can recover pending work before listen() completes.
 * Isolated diagnostics must explicitly supply a fresh Store to FfServer.
 */
export function createFfServer(env: NodeJS.ProcessEnv = process.env): FfServer {
  const { config, dataDir, configPath } = loadConfig(env);
  const credentialStore = new SystemCredentialStore();
  // New UI-entered keys live in the system store. This is memory-only
  // hydration for the provider constructor; config.json remains key-free.
  const keychainKey = credentialStore.readGlmApiKey();
  if (keychainKey && config.providers.glm) {
    config.providers.glm = {
      ...config.providers.glm,
      apiKey: keychainKey,
      // Keys created by FF's connection UI are bound to this official
      // endpoint. Never carry one into a legacy/custom URL on restart.
      baseUrl: "https://api.z.ai/api/coding/paas/v4",
    };
  }
  const store = new Store(resolve(dataDir, "ff.db"));
  return new FfServer({
    config,
    configPath,
    dataDir,
    store,
    providers: createProviders(config),
    credentialStore,
  });
}

async function main(): Promise<void> {
  const server = createFfServer();
  const address = await server.listen();
  const visibleHost = address.host === "0.0.0.0" ? "127.0.0.1" : address.host;
  console.log(`ff is running at http://${visibleHost}:${address.port}`);

  const shutdown = async (): Promise<void> => {
    try {
      await server.close();
      process.exit(0);
    } catch (error) {
      // A failed ACP ownership proof deliberately leaves HTTP and the Store
      // lease alive. Report it without an unhandled rejection or automatic
      // exit; an operator can inspect the daemon and decide how to recover.
      console.error("ff could not shut down safely; provider ownership is still held", error);
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
