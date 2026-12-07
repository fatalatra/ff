/**
 * A failed Windows `taskkill /t` means only the root process can be signalled
 * portably. That fallback is useful cleanup, but it is not proof that the
 * descendant tree was contained.
 */
export interface WindowsTreeSignalPolicy {
  treeVerified: boolean;
  signalRootFallback: boolean;
}

export type WindowsTreeSignalOutcome =
  | "taskkill_succeeded"
  | "taskkill_failed"
  | "normal_exit"
  | "root_unavailable";

// `normal_exit` is an explicit compatibility boundary: without a Job Object,
// Windows cannot inventory descendants after a trusted short-lived CLI has
// already closed. Once an attempted taskkill fails, callers must instead use
// `root_unavailable` if root-only fallback closes it before the hard phase.

export function windowsTreeSignalPolicy(outcome: WindowsTreeSignalOutcome): WindowsTreeSignalPolicy {
  switch (outcome) {
    case "taskkill_succeeded":
      return { treeVerified: true, signalRootFallback: false };
    case "taskkill_failed":
      return { treeVerified: false, signalRootFallback: true };
    case "normal_exit":
      return { treeVerified: true, signalRootFallback: false };
    case "root_unavailable":
      return { treeVerified: false, signalRootFallback: false };
  }
}

/**
 * A fresh successful hard taskkill /T /F is authoritative. Merely observing
 * the root exit after a failed soft attempt is represented as a false hard
 * result and therefore cannot turn root-only fallback into tree proof.
 */
export function windowsEscalatedTreeCleanupVerified(
  _termTreeVerified: boolean,
  hardKillTreeVerified: boolean,
): boolean {
  // A successful taskkill /T /F is an authoritative fresh tree operation and
  // can recover from a failed soft attempt. Root-only fallback cannot: if that
  // closes the root, the hard phase reports root_unavailable and remains false.
  return hardKillTreeVerified;
}

export interface ProcessInventoryObservation<T> {
  inventory: T;
  rootExitedBeforeInventory: boolean;
  rootExitedAfterInventory: boolean;
}

/** Sample root liveness on both sides of an asynchronous process inventory. */
export async function observeProcessInventory<T>(
  rootExited: () => boolean,
  inventory: () => Promise<T>,
): Promise<ProcessInventoryObservation<T>> {
  const rootExitedBeforeInventory = rootExited();
  const result = await inventory();
  return {
    inventory: result,
    rootExitedBeforeInventory,
    rootExitedAfterInventory: rootExited(),
  };
}

/**
 * Decide whether a numeric POSIX PGID is still safe to signal after an async
 * inventory. A root transition during that inventory is ambiguous: the PGID
 * may already have been recycled, so the caller must fail closed or rescan.
 */
export interface PosixProcessGroupPolicy {
  signalGroup: boolean;
  treeVerified: boolean;
}

export function posixProcessGroupPolicy(
  processGroupId: number | undefined,
  groupPids: readonly number[],
  markedPids: readonly number[],
  rootExitedBeforeInventory: boolean,
  rootExitedAfterInventory: boolean,
): PosixProcessGroupPolicy {
  if (
    processGroupId === undefined
    || !Number.isSafeInteger(processGroupId)
    || processGroupId <= 0
    || groupPids.length === 0
  ) {
    return { signalGroup: false, treeVerified: true };
  }
  // A live root pins its numeric PID/PGID identity. Once it has exited there is
  // no portable way to distinguish original markerless members from a recycled
  // group, even when the replacement leader is absent from this one snapshot.
  if (!rootExitedBeforeInventory && !rootExitedAfterInventory) {
    return { signalGroup: true, treeVerified: true };
  }
  const marked = new Set(markedPids);
  return {
    signalGroup: false,
    treeVerified: groupPids.every((pid) => marked.has(pid)),
  };
}
