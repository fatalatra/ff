import type { PermissionMode } from "./domain.js";
import { DEFAULT_PORT } from "./protocol.js";

/** Runtime-safe permission modes shared by configuration and API validation. */
export const PERMISSION_MODES = ["ask", "accept_edits", "auto", "read_only"] as const satisfies readonly PermissionMode[];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * ff daemon configuration. Stored at $FF_HOME/config.json (default ~/.ff).
 * Provider sections are passed verbatim to the corresponding ProviderFactory.
 */
export interface FfConfig {
  port: number;
  /** Bind host; keep loopback unless you know what you are doing. */
  host: string;
  defaultProviderId: string;
  defaultPermissionMode: PermissionMode;
  providers: {
    /** Native OpenAI-compatible runtime, preset for GLM Coding Plan (z.ai). */
    glm?: GlmProviderConfig;
    /** ACP agents launched over stdio. Key = provider id suffix, e.g. "grok" -> "acp-grok". */
    acp?: Record<string, AcpAgentConfig>;
  };
}

export interface GlmProviderConfig {
  enabled?: boolean;
  /**
   * API key. Resolution order: this field -> $FF_GLM_API_KEY -> $ZAI_API_KEY ->
   * $ZHIPU_API_KEY -> OpenCode's zai-coding-plan profile -> Z.AI-compatible
   * ~/.claude/settings.json. Discovered CLI credentials remain in memory and
   * are not copied into ff configuration.
   */
  apiKey?: string;
  /** OpenAI-compatible base URL. Default: https://api.z.ai/api/coding/paas/v4 */
  baseUrl?: string;
  /** Default model id, e.g. "glm-5.2" or "glm-5.3". */
  defaultModel?: string;
  /** Extra models to expose in the UI besides the built-in list. */
  models?: string[];
  /** Max agent loop iterations per turn. Default 200. */
  maxTurns?: number;
  /** Max output tokens per model call. Default 32768. */
  maxOutputTokens?: number;
  /** Enable extended thinking. Default true. */
  thinking?: boolean;
}

export interface AcpAgentConfig {
  enabled?: boolean;
  /** Display name, e.g. "Grok Build". */
  name: string;
  /** Executable. Default for grok: "grok". */
  command: string;
  /** Args to start the agent in ACP-over-stdio mode. For grok: ["agent", "stdio"]. */
  args: string[];
  env?: Record<string, string>;
  /** Default model id if the agent exposes several. */
  defaultModel?: string;
}

export const DEFAULT_CONFIG: FfConfig = {
  port: DEFAULT_PORT,
  host: "127.0.0.1",
  defaultProviderId: "glm",
  // Root chats may ask before mutating by default. Child threads have a stricter
  // read-only default at the API boundary because they can run concurrently.
  defaultPermissionMode: "ask",
  providers: {
    glm: {
      enabled: true,
      baseUrl: "https://api.z.ai/api/coding/paas/v4",
      defaultModel: "glm-5.2",
    },
    acp: {
      grok: {
        enabled: true,
        name: "Grok Build",
        command: "grok",
        args: ["agent", "stdio"],
      },
    },
  },
};
