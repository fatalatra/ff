import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderConnectionInfo } from "@ff/shared";
import { ApiError } from "./api.js";
import { providerConnectionErrorText, providerConnectionStatus } from "./provider-connections.js";

test("provider setup never renders upstream credential errors", () => {
  const error = new ApiError("ZAI_SECRET=do-not-render", 422, "provider_connection_failed");
  assert.equal(providerConnectionErrorText(error), "Не удалось подтвердить доступ GLM. Проверьте ключ или лимит Coding Plan.");
  assert.doesNotMatch(providerConnectionErrorText(error), /SECRET|do-not-render/);
});

test("provider connection status exposes only safe connection metadata", () => {
  const connected: ProviderConnectionInfo = {
    providerId: "glm", displayName: "GLM Coding Plan", authKind: "api_key", connected: true,
    credentialStorage: "system_keychain", credentialSource: "macOS Keychain",
    health: { ok: true, readiness: "verified", detail: "Connected" },
  };
  assert.deepEqual(providerConnectionStatus(connected), {
    label: "Подключено", detail: "macOS Keychain", tone: "ok",
  });
  assert.equal(providerConnectionStatus(undefined).label, "Не подключено");
  assert.match(providerConnectionStatus(undefined, "acp-grok").detail, /Grok CLI/);
});

test("configured is not presented as an upstream verified provider", () => {
  const configured: ProviderConnectionInfo = {
    providerId: "glm", displayName: "GLM Coding Plan", authKind: "api_key", connected: true,
    credentialStorage: "system_keychain", health: { ok: true, readiness: "configured", detail: "Key found" },
  };
  assert.equal(providerConnectionStatus(configured).label, "Нужно проверить");
});
