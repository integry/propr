import { executeDockerCommand } from '../claude/docker/dockerExecutor.js';
import type { AgentConfig } from './types.js';
import { builtInDockerRuntimeSelected, operatorAgentRunner, selectedAgentRuntimeNames } from './runtime/runtimeSelection.js';

// Keys are execution images from the registered agent, never the incoming
// config or the feed. Read only the provider CLI's image label; do not pull,
// build, start the image, run an agent, or expose other Docker labels.
const cache = new Map<string, { until: number; value: Promise<string | undefined> }>();
const stable = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
// Generated bundles identify the CLI matrix and build inputs; runtime overlays identify the base image ID.
export function isVersionedLocalImage(image: string): boolean {
  return /^(?:propr\/agent:bundle-[a-f0-9]{12}-[a-f0-9]{6}|propr\/runtime-agent:[a-f0-9]{16})$|@sha256:[a-f0-9]{64}$/.test(image);
}
export function usesLocalCatalogImage(config: Pick<AgentConfig, 'runtime'>): boolean {
  const runners = selectedAgentRuntimeNames(config);
  return builtInDockerRuntimeSelected() && runners.length === 1 && runners[0] === 'docker' && !operatorAgentRunner('docker');
}
async function inspectVersion(image: string, type: AgentConfig['type']): Promise<string | undefined> {
  const result = await executeDockerCommand('docker', ['image', 'inspect', '--format', `{{index .Config.Labels "dev.propr.agent.${type}.version"}}`, image], { timeout: 1500 });
  const v = result.stdout?.trim();
  return result.exitCode === 0 && stable.test(v) ? v : undefined;
}
export async function verifiedLocalCliVersion(live: AgentConfig, inspect = inspectVersion, cacheResult = true): Promise<string | undefined> {
  if (!live.enabled || live.type === 'dot' || !usesLocalCatalogImage(live) || !/^propr\/(?:agent|runtime-agent):[a-zA-Z0-9][a-zA-Z0-9.:@_-]{0,255}$/.test(live.dockerImage)) return;
  const key = live.dockerImage + ' ' + live.type;
  const found = cacheResult ? cache.get(key) : undefined;
  if (found && found.until > Date.now()) return found.value;
  const value = inspect(live.dockerImage, live.type).then(version => version && stable.test(version) ? version : undefined).catch(() => undefined);
  if (cacheResult) {
    if (cache.size >= 128) cache.clear();
    cache.set(key, { until: Date.now() + 30_000, value });
  }
  return value;
}
