import { executeDockerCommand } from '../claude/docker/dockerExecutor.js';
import type { AgentConfig } from './types.js';
import { builtInDockerRuntimeSelected, operatorAgentRunner, selectedAgentRuntimeNames } from './runtime/runtimeSelection.js';

// Keys are execution images from the registered agent, never the incoming
// config or the feed. Read only the provider CLI's image label; do not pull,
// build, start the image, run an agent, or expose other Docker labels.
const cache = new Map<string, { until: number; value: Promise<string | undefined> }>();
const stable = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
export function usesLocalCatalogImage(config: Pick<AgentConfig, 'runtime'>): boolean {
  const runners = selectedAgentRuntimeNames(config);
  return builtInDockerRuntimeSelected() && runners.length === 1 && runners[0] === 'docker' && !operatorAgentRunner('docker');
}
async function inspectVersion(image: string, type: AgentConfig['type']): Promise<string | undefined> {
  const result = await executeDockerCommand('docker', ['image', 'inspect', '--format', `{{index .Config.Labels "dev.propr.agent.${type}.version"}}`, image], { timeout: 1500 });
  const v = result.stdout?.trim();
  return result.exitCode === 0 && stable.test(v) ? v : undefined;
}
export async function verifiedLocalCliVersion(live: AgentConfig, inspect = inspectVersion): Promise<string | undefined> {
  if (!live.enabled || live.type === 'dot' || !usesLocalCatalogImage(live) || !/^propr\/(?:agent|runtime-agent):[a-zA-Z0-9][a-zA-Z0-9.:@_-]{0,255}$/.test(live.dockerImage)) return;
  const key = live.dockerImage + ' ' + live.type;
  const found = cache.get(key);
  if (found && found.until > Date.now()) return found.value;
  if (cache.size >= 128) cache.clear();
  const value = inspect(live.dockerImage, live.type).then(version => version && stable.test(version) ? version : undefined).catch(() => undefined);
  cache.set(key, { until: Date.now() + 30_000, value }); return value;
}
