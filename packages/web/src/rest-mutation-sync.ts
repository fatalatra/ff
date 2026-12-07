export interface RestMutationSyncOptions {
  liveOnline: boolean;
  refreshThread: () => Promise<unknown>;
  refreshProject?: () => Promise<unknown>;
  refreshStatus: () => Promise<unknown>;
}

/**
 * WebSocket delivery is an optimization, not the acknowledgement path. After
 * a successful REST mutation with Live offline, immediately rebuild every
 * visible status surface from REST.
 */
export async function syncAfterRestMutation(options: RestMutationSyncOptions): Promise<boolean> {
  if (options.liveOnline) return true;
  const jobs = [options.refreshThread(), options.refreshStatus()];
  if (options.refreshProject) jobs.push(options.refreshProject());
  const results = await Promise.allSettled(jobs);
  return results.every((result) => result.status === "fulfilled" && result.value !== false);
}
