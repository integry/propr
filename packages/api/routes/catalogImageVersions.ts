import { executeDockerCommand, type AgentConfig } from '@propr/core';
import { compareStableVersions, type ModelInfo } from '@propr/shared';
import type { AgentRegistrySync } from './configRoutesAgentsTypes.js';

// Keys are execution images from the registered agent, never the incoming
// config or the feed. Read only the provider CLI's image label; do not pull,
// build, start the image, run an agent, or expose other Docker labels.
const cache = new Map<string, { until: number; value: Promise<string | undefined> }>();
const stable = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
function isLocal(config: AgentConfig) {
  const selected = config.runtime ?? process.env.PROPR_AGENT_RUNTIME ?? 'docker';
  return selected === 'docker' || (Array.isArray(selected) && selected.length === 1 && selected[0] === 'docker');
}
async function inspectVersion(image: string, type: AgentConfig['type']): Promise<string | undefined> {
  const result = await executeDockerCommand('docker', ['image', 'inspect', '--format', `{{index .Config.Labels "dev.propr.agent.${type}.version"}}`, image], { timeout: 1500 });
  const v = result.stdout?.trim();
  return result.exitCode === 0 && stable.test(v) ? v : undefined;
}
export async function localCatalogVersion(config: AgentConfig, registry: AgentRegistrySync, inspect = inspectVersion): Promise<string | undefined> {
  if (!config.enabled || config.type === 'dot' || !isLocal(config)) return;
  const live = registry.getAgentByAlias?.(config.alias)?.config;
  if (!live || !isLocal(live) || live.id !== config.id || live.type !== config.type || !live.enabled || !/^propr\/(?:agent|runtime-agent):[a-zA-Z0-9][a-zA-Z0-9.:@_-]{0,255}$/.test(live.dockerImage)) return;
  const key = live.dockerImage + ' ' + live.type;
  const found = cache.get(key);
  if (found && found.until > Date.now()) return found.value;
  if (cache.size >= 128) cache.clear();
  const value = inspect(live.dockerImage, live.type).then(version => version && stable.test(version) ? version : undefined).catch(() => undefined);
  cache.set(key, { until: Date.now() + 30_000, value }); return value;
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
