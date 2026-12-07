import type { FfConfig, Provider } from "@ff/shared";
import { createGlmProvider } from "@ff/provider-glm";
import { createAcpProvider, createGrokBuildProvider } from "@ff/provider-acp";

export function createProviders(config: FfConfig): Map<string, Provider> {
  const providers = new Map<string, Provider>();
  if (config.providers.glm?.enabled !== false) {
    const provider = createGlmProvider(config.providers.glm);
    providers.set(provider.descriptor.id, provider);
  }

  for (const [key, value] of Object.entries(config.providers.acp ?? {})) {
    const acp = value;
    if (acp.enabled === false) continue;
    const provider = key === "grok" ? createGrokBuildProvider({
      id: "acp-grok",
      name: acp.name,
      command: acp.command,
      args: acp.args,
      env: acp.env,
      defaultModel: acp.defaultModel,
    }) : createAcpProvider({
      id: `acp-${key}`,
      name: acp.name,
      command: acp.command,
      args: acp.args,
      env: acp.env,
      defaultModel: acp.defaultModel,
    });
    providers.set(provider.descriptor.id, provider);
  }
  return providers;
}
