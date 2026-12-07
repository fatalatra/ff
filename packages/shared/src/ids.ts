const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lowercase

/** Sortable-ish id: 8 chars of ms timestamp (base32) + 16 random chars (80 bits). */
function shortId(): string {
  const ts = Date.now();
  let out = "";
  let t = ts;
  for (let i = 0; i < 8; i++) {
    out = ALPHABET[t % 32] + out;
    t = Math.floor(t / 32);
  }
  // Web Crypto is available in supported browsers and Node 24. Keeping the
  // shared package on this standard API prevents a Node builtin from leaking
  // into the browser bundle while retaining cryptographic randomness.
  const rnd = new Uint8Array(16);
  globalThis.crypto.getRandomValues(rnd);
  for (const byte of rnd) out += ALPHABET[byte % 32];
  return out;
}

export const newId = {
  project: () => `proj_${shortId()}`,
  environment: () => `env_${shortId()}`,
  thread: () => `thr_${shortId()}`,
  queuedTurn: () => `qturn_${shortId()}`,
  message: () => `msg_${shortId()}`,
  toolCall: () => `call_${shortId()}`,
  permission: () => `perm_${shortId()}`,
};

export function nowIso(): string {
  return new Date().toISOString();
}
