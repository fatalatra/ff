import type { ProviderInfo, StatusResponse } from "@ff/shared";

/** Status already contains the provider catalogue. Share one in-flight read
 * across startup, reconnects and polling, and publish only from here: a slow
 * project-list response must never replay an older provider snapshot. */
export function createProviderStatusRefresh(
  read: () => Promise<StatusResponse>,
  apply: (snapshot: StatusResponse) => void,
): () => Promise<StatusResponse> {
  let pending: Promise<StatusResponse> | undefined;
  let providers: ProviderInfo[] | undefined;
  let providerSignature: string | undefined;
  return () => {
    if (pending) return pending;
    pending = Promise.resolve().then(read).then((snapshot) => {
      const signature = JSON.stringify(snapshot.providers);
      if (signature !== providerSignature) {
        providers = snapshot.providers;
        providerSignature = signature;
      }
      // Keep the catalogue identity stable when only uptime/counts changed.
      const next = { ...snapshot, providers: providers! };
      apply(next);
      return next;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
