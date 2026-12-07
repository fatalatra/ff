import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";

async function configFixture(t: test.TestContext, value: unknown): Promise<NodeJS.ProcessEnv> {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = resolve(directory, "config.json");
  await writeFile(configPath, JSON.stringify(value));
  return { FF_HOME: directory, FF_CONFIG: configPath };
}

test("configuration rejects an invalid permission mode with its JSON path", async (t) => {
  const env = await configFixture(t, { defaultPermissionMode: "anything_goes" });
  assert.throws(
    () => loadConfig(env),
    /config\.defaultPermissionMode.*ask, accept_edits, auto, read_only/,
  );
});

test("configuration rejects malformed provider settings before provider construction", async (t) => {
  const env = await configFixture(t, {
    providers: { acp: { review: { name: "Review", command: 42, args: ["stdio"] } } },
  });
  assert.throws(() => loadConfig(env), /config\.providers\.acp\.review\.command.*string/);
});

test("configuration rejects an unavailable default provider", async (t) => {
  const env = await configFixture(t, { defaultProviderId: "acp-missing" });
  assert.throws(() => loadConfig(env), /config\.defaultProviderId.*acp-missing/);
});

test("configuration deep-merges partial built-in ACP overrides", async (t) => {
  const env = await configFixture(t, { providers: { acp: { grok: { enabled: false } } } });
  const { config } = loadConfig(env);
  assert.equal(config.providers.acp?.grok?.enabled, false);
  assert.equal(config.providers.acp?.grok?.command, "grok");
  assert.deepEqual(config.providers.acp?.grok?.args, ["agent", "stdio"]);
  assert.equal(config.defaultPermissionMode, "ask");
});

test("configuration rejects plaintext remote GLM credentials but permits loopback development", async (t) => {
  const remote = await configFixture(t, {
    providers: { glm: { baseUrl: "http://api.example.invalid/v1", apiKey: "test-only" } },
  });
  assert.throws(() => loadConfig(remote), /baseUrl.*https.*loopback/iu);

  const local = await configFixture(t, {
    providers: { glm: { baseUrl: "http://127.0.0.1:48080/v1", apiKey: "test-only" } },
  });
  assert.equal(loadConfig(local).config.providers.glm?.baseUrl, "http://127.0.0.1:48080/v1");
});

test("FF_PORT requires a complete numeric value", async (t) => {
  const env = await configFixture(t, {});
  assert.throws(() => loadConfig({ ...env, FF_PORT: "45991oops" }), /Invalid server port/);
});
