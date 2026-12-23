import { usesLocalCatalogImage, verifiedLocalCliVersion, type AgentConfig } from '@propr/core';
import { compareStableVersions, type ModelInfo } from '@propr/shared';
import type { AgentRegistrySync } from './configRoutesAgentsTypes.js';

export async function localCatalogVersion(config: AgentConfig, registry: AgentRegistrySync, inspect?: Parameters<typeof verifiedLocalCliVersion>[1]): Promise<string | undefined> {
  if (!config.enabled || config.type === 'dot' || !usesLocalCatalogImage(config)) return;
  const live = registry.getAgentByAlias?.(config.alias)?.config;
  if (!live || live.id !== config.id || live.type !== config.type) return;
  return verifiedLocalCliVersion(live, inspect);
}
export async function newlyIncompatibleModel(
  configs: AgentConfig[], previous: AgentConfig[], registry: AgentRegistrySync,
  { getModel, versionFor = localCatalogVersion }: { getModel: (id: string) => ModelInfo | undefined; versionFor?: typeof localCatalogVersion },
): Promise<string | undefined> {
  for (const config of configs) {
    const saved = previous.find(p => p.id === config.id && p.type === config.type);
    const selected = new Set(config.supportedModels.filter(id => !saved?.supportedModels.includes(id)));
    if (config.defaultModel && config.defaultModel !== saved?.defaultModel) selected.add(config.defaultModel);
    const added = Array.from(selected, getModel).filter(m => m?.minAgentVersion);
    if (!added.length) continue;
    const version = await versionFor(config, registry);
    if (!version) continue;
    const unavailable = added.find(m => m?.minAgentVersion && compareStableVersions(version, m.minAgentVersion) < 0);
    if (unavailable) return `${unavailable.name} requires ${config.type} CLI ${unavailable.minAgentVersion} or newer; the current local agent image has ${version}. Choose a newer CLI and rebuild the image first.`;
  }
}
