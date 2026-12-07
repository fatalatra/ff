import { createRequire } from "node:module";
import type { Entry } from "@napi-rs/keyring";

/**
 * Credentials entered through FF belong to the operating-system secret store,
 * not ff.db or config.json. Keep the service/account names stable so desktop
 * builds can reuse the same connection after an application update.
 */
const SERVICE = "ff";
const GLM_ACCOUNT = "provider:glm";
const require = createRequire(import.meta.url);

export class CredentialStoreUnavailableError extends Error {
  constructor() {
    super("The system credential store is unavailable. FF will not save provider keys in a file.");
  }
}

function entry(account: string): Entry {
  try {
    // Load the native binding only at credential access time. A Linux server or
    // a damaged optional package must not prevent the ordinary FF daemon from
    // starting; new key entry will instead fail closed.
    const keyring = require("@napi-rs/keyring") as { Entry: new (service: string, username: string) => Entry };
    return new keyring.Entry(SERVICE, account);
  } catch {
    throw new CredentialStoreUnavailableError();
  }
}

function safeSecret(value: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export interface ProviderCredentialStore {
  available(): boolean;
  readGlmApiKey(): string | undefined;
  saveGlmApiKey(apiKey: string): void;
  deleteGlmApiKey(): void;
}

/** Native Keychain on macOS and Windows Credential Manager on Windows. */
export class SystemCredentialStore implements ProviderCredentialStore {
  available(): boolean {
    try {
      // Constructing does not write or enumerate credentials. Reading is the
      // only reliable availability probe across macOS and Windows.
      entry(GLM_ACCOUNT).getPassword();
      return true;
    } catch {
      return false;
    }
  }

  readGlmApiKey(): string | undefined {
    try {
      return safeSecret(entry(GLM_ACCOUNT).getPassword());
    } catch {
      return undefined;
    }
  }

  saveGlmApiKey(apiKey: string): void {
    const secret = apiKey.trim();
    if (!secret) throw new TypeError("Provider key must not be empty");
    try {
      entry(GLM_ACCOUNT).setPassword(secret);
    } catch {
      throw new CredentialStoreUnavailableError();
    }
  }

  deleteGlmApiKey(): void {
    try {
      entry(GLM_ACCOUNT).deletePassword();
    } catch {
      throw new CredentialStoreUnavailableError();
    }
  }
}
