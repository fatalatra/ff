import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_CONFIG,
  isPermissionMode,
  PERMISSION_MODES,
  type AcpAgentConfig,
  type FfConfig,
  type GlmProviderConfig,
} from "@ff/shared";

export interface LoadedConfig {
  config: FfConfig;
  dataDir: string;
  configPath: string;
}

interface FileProviderConfig {
  glm?: GlmProviderConfig;
  acp?: Record<string, Partial<AcpAgentConfig>>;
}

interface FileConfig {
  port?: number;
  host?: string;
  defaultProviderId?: string;
  defaultPermissionMode?: FfConfig["defaultPermissionMode"];
  providers?: FileProviderConfig;
}

function configError(path: string, message: string): never {
  throw new Error(`Invalid configuration at ${path}: ${message}`);
}

function assertRecord(value: unknown, path: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) configError(path, "must be an object");
}

function assertOptionalBoolean(record: Record<string, unknown>, key: string, path: string): void {
  if (record[key] !== undefined && typeof record[key] !== "boolean") configError(`${path}.${key}`, "must be a boolean");
}

function assertOptionalString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: { nonEmpty?: boolean } = {},
): void {
  const value = record[key];
  if (value === undefined) return;
  if (typeof value !== "string") configError(`${path}.${key}`, "must be a string");
  if (options.nonEmpty && !value.trim()) configError(`${path}.${key}`, "must not be empty");
}

function assertOptionalPositiveInteger(record: Record<string, unknown>, key: string, path: string): void {
  const value = record[key];
  if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < 1)) {
    configError(`${path}.${key}`, "must be a positive integer");
  }
}

function assertOptionalStringArray(record: Record<string, unknown>, key: string, path: string): void {
  const value = record[key];
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    configError(`${path}.${key}`, "must be an array of non-empty strings");
  }
}

function assertGlmConfig(value: unknown, path: string): asserts value is GlmProviderConfig {
  assertRecord(value, path);
  assertOptionalBoolean(value, "enabled", path);
  for (const key of ["apiKey", "baseUrl", "defaultModel"] as const) {
    assertOptionalString(value, key, path, { nonEmpty: true });
  }
  assertOptionalStringArray(value, "models", path);
  assertOptionalPositiveInteger(value, "maxTurns", path);
  assertOptionalPositiveInteger(value, "maxOutputTokens", path);
  assertOptionalBoolean(value, "thinking", path);
  if (typeof value.baseUrl === "string") {
    let url: URL;
    try {
      url = new URL(value.baseUrl);
    } catch {
      configError(`${path}.baseUrl`, "must be a valid HTTP(S) URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      configError(`${path}.baseUrl`, "must use http or https");
    }
    const loopback = url.hostname === "localhost"
      || url.hostname === "127.0.0.1"
      || url.hostname === "[::1]";
    if (url.protocol === "http:" && !loopback) {
      configError(`${path}.baseUrl`, "must use https unless the endpoint is loopback");
    }
  }
}

function assertAcpConfig(value: unknown, path: string): asserts value is Partial<AcpAgentConfig> {
  assertRecord(value, path);
  assertOptionalBoolean(value, "enabled", path);
  for (const key of ["name", "command", "defaultModel"] as const) {
    assertOptionalString(value, key, path, { nonEmpty: true });
  }
  assertOptionalStringArray(value, "args", path);
  if (value.env !== undefined) {
    assertRecord(value.env, `${path}.env`);
    for (const [key, entry] of Object.entries(value.env)) {
      if (!key || typeof entry !== "string") configError(`${path}.env.${key || "<empty>"}`, "must be a string");
    }
  }
}

function assertFileConfig(value: unknown): asserts value is FileConfig {
  assertRecord(value, "config");
  if (value.port !== undefined && (!Number.isSafeInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65_535)) {
    configError("config.port", "must be an integer between 1 and 65535");
  }
  assertOptionalString(value, "host", "config", { nonEmpty: true });
  assertOptionalString(value, "defaultProviderId", "config", { nonEmpty: true });
  if (value.defaultPermissionMode !== undefined && !isPermissionMode(value.defaultPermissionMode)) {
    configError("config.defaultPermissionMode", `must be one of ${PERMISSION_MODES.join(", ")}`);
  }
  if (value.providers === undefined) return;
  assertRecord(value.providers, "config.providers");
  if (value.providers.glm !== undefined) assertGlmConfig(value.providers.glm, "config.providers.glm");
  if (value.providers.acp !== undefined) {
    assertRecord(value.providers.acp, "config.providers.acp");
    for (const [key, entry] of Object.entries(value.providers.acp)) {
      if (!key.trim() || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(key)) {
        configError(`config.providers.acp.${key || "<empty>"}`, "provider key must contain 1-64 letters, digits, _ or -");
      }
      assertAcpConfig(entry, `config.providers.acp.${key}`);
    }
  }
}

function mergeConfig(input: FileConfig): FfConfig {
  const defaultAcp = DEFAULT_CONFIG.providers.acp ?? {};
  const overrides = input.providers?.acp ?? {};
  const acp: Record<string, AcpAgentConfig> = {};
  for (const key of new Set([...Object.keys(defaultAcp), ...Object.keys(overrides)])) {
    const value = { ...defaultAcp[key], ...overrides[key] };
    if (typeof value.name !== "string" || !value.name.trim()) {
      configError(`config.providers.acp.${key}.name`, "is required for custom ACP providers");
    }
    if (typeof value.command !== "string" || !value.command.trim()) {
      configError(`config.providers.acp.${key}.command`, "is required for custom ACP providers");
    }
    if (!Array.isArray(value.args) || value.args.some((entry) => typeof entry !== "string" || !entry.trim())) {
      configError(`config.providers.acp.${key}.args`, "is required and must contain non-empty strings");
    }
    acp[key] = {
      enabled: value.enabled,
      name: value.name,
      command: value.command,
      args: [...value.args],
      env: value.env,
      defaultModel: value.defaultModel,
    };
  }

  return {
    port: input.port ?? DEFAULT_CONFIG.port,
    host: input.host ?? DEFAULT_CONFIG.host,
    defaultProviderId: input.defaultProviderId ?? DEFAULT_CONFIG.defaultProviderId,
    defaultPermissionMode: input.defaultPermissionMode ?? DEFAULT_CONFIG.defaultPermissionMode,
    providers: {
      glm: { ...DEFAULT_CONFIG.providers.glm, ...input.providers?.glm },
      acp,
    },
  };
}

function validateMergedConfig(config: FfConfig): void {
  if (!isPermissionMode(config.defaultPermissionMode)) {
    configError("config.defaultPermissionMode", `must be one of ${PERMISSION_MODES.join(", ")}`);
  }
  const acpKey = config.defaultProviderId.startsWith("acp-") ? config.defaultProviderId.slice(4) : undefined;
  const providerAvailable = config.defaultProviderId === "glm"
    ? config.providers.glm?.enabled !== false
    : acpKey !== undefined
      ? config.providers.acp?.[acpKey] !== undefined && config.providers.acp[acpKey]?.enabled !== false
      : false;
  if (!providerAvailable) {
    configError(
      "config.defaultProviderId",
      `references unavailable provider ${JSON.stringify(config.defaultProviderId)}`,
    );
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const dataDir = resolve(env.FF_HOME || `${homedir()}/.ff`);
  const configPath = resolve(env.FF_CONFIG || `${dataDir}/config.json`);
  let fileConfig: FileConfig = {};

  if (existsSync(configPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
      assertFileConfig(parsed);
      fileConfig = parsed;
    } catch (error) {
      throw new Error(`Could not read ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const config = mergeConfig(fileConfig);
  if (env.FF_PORT !== undefined) config.port = Number(env.FF_PORT);
  if (env.FF_HOST !== undefined) config.host = env.FF_HOST;
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
    throw new Error(`Invalid server port: ${String(config.port)}`);
  }
  if (!config.host.trim()) throw new Error("Invalid server host: must not be empty");
  validateMergedConfig(config);

  const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  if (!loopbackHosts.has(config.host) && env.FF_UNSAFE_ALLOW_REMOTE !== "1") {
    throw new Error(
      `Refusing non-loopback bind (${config.host}) without authentication. `
      + "Use a trusted reverse proxy, or set FF_UNSAFE_ALLOW_REMOTE=1 to acknowledge the risk.",
    );
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  if (!existsSync(configPath)) {
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }

  return { config, dataDir, configPath };
}

/**
 * Persist non-secret provider preferences after the credential has been put in
 * the OS keychain. API keys are intentionally omitted even if a legacy config
 * contained one, so a successful connection migrates that secret out of the
 * JSON file rather than creating another plaintext copy.
 */
export function persistConnectionConfig(configPath: string, config: FfConfig): void {
  const persisted: FileConfig = {
    // Port 0 is an isolated-test listener convention, never a durable user
    // setting. Keep the checked-in/default runtime port in that case.
    port: config.port === 0 ? DEFAULT_CONFIG.port : config.port,
    host: config.host,
    defaultProviderId: config.defaultProviderId,
    defaultPermissionMode: config.defaultPermissionMode,
    providers: {
      glm: config.providers.glm
        ? {
          enabled: config.providers.glm.enabled,
          baseUrl: config.providers.glm.baseUrl,
          defaultModel: config.providers.glm.defaultModel,
          models: config.providers.glm.models,
          maxTurns: config.providers.glm.maxTurns,
          maxOutputTokens: config.providers.glm.maxOutputTokens,
          thinking: config.providers.glm.thinking,
        }
        : undefined,
      acp: config.providers.acp,
    },
  };
  assertFileConfig(persisted);
  const directory = dirname(configPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${configPath}.new-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(persisted, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, configPath);
    chmodSync(configPath, 0o600);
  } finally {
    if (existsSync(temporaryPath)) {
      try { unlinkSync(temporaryPath); } catch { /* best-effort temporary cleanup */ }
    }
  }
}
