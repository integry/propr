import type { Agent } from '../agents/types.js';
import type { ListedAgentRunner } from '../agents/runtime/registry.js';
import { checkRemoteRuntimeReadiness } from '../agents/runtime/remoteRuntimeReadiness.js';

import { compareStableVersions } from '@propr/shared';
import { catalogModel } from '../config/modelCatalogView.js';
import { verifiedLocalCliVersion } from '../agents/localCatalogImage.js';

export async function accountModelCompatible(agent: Agent, model: string,
  minimum = catalogModel(model)?.minAgentVersion, versionFor = verifiedLocalCliVersion): Promise<boolean> {
  if (!minimum) return true;
  const measured = await versionFor(agent.config);
  return !measured || compareStableVersions(measured, minimum) >= 0;
}

// A group's admission needs an available runner, not an actual provider invocation. Probe each
// physical configuration at most once per 30s per worker; replacing the registry object drops its cache.
const probes = new WeakMap<Agent, { expires: number; ready: Promise<boolean> }>();
export async function anyListedRunnerReady(listed: readonly Pick<ListedAgentRunner, 'runner' | 'refusal'>[],
  probe: (runnerId: string) => Promise<boolean>): Promise<boolean> {
  for (const entry of listed) {
    if (!entry.refusal && await probe(entry.runner.id).catch(() => false)) return true;
  }
  return false;
}
async function inspectRunners(agent: Agent) {
  const { resolveAgentRunnerList } = await import('../agents/runtime/registry.js');
  const { selectedAgentRunner } = await import('../agents/runtime/runtimeSelection.js');
  return anyListedRunnerReady(resolveAgentRunnerList(agent.config), async id => {
    const runner = selectedAgentRunner(id);
    if (runner.kind === 'docker') return agent.healthCheck();
    const status = await checkRemoteRuntimeReadiness(agent.config, runner.kind, runner.environment, { runnerId: id });
    return status?.ready ?? false;
  });
}
export function providerAccountReady(agent: Agent): Promise<boolean> {
  const prior = probes.get(agent);
  if (prior && prior.expires > Date.now()) return prior.ready;
  const ready = inspectRunners(agent).catch(() => false);
  probes.set(agent, { expires: Date.now() + 30_000, ready });
  return ready;
}
