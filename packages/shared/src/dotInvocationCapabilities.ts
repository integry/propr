import { antigravitySupportedModel } from './antigravityCompatibility.js';
import type { SyntheticAgentConfig } from './syntheticAgents.js';

export const DOT_AUTOMATION_REFUSAL = 'Dot uses the tools available in its connected host. ProPR Automations, including Dry Run, currently require a managed runtime. Choose a managed coding agent or a routing pool without Dot.';
export const DOT_PLAYGROUND_REFUSAL = 'Dot needs an assigned repository and cannot run in Playground. Choose another model or use a ProPR task.';

interface DirectAgentReference {
  enabled: boolean;
  type: string;
  supportedModels: string[];
}

/** A pool can route to any eligible member, including during retries and failover. */
export function syntheticModelMayRouteToDot(
  agent: SyntheticAgentConfig,
  requestedModel: string | null | undefined,
  resolveDirect: (alias: string) => DirectAgentReference | undefined,
): boolean {
  if (!agent.enabled) return false;
  const model = agent.models.find(choice => choice.enabled && choice.id === (requestedModel || agent.defaultModel));
  return model?.members.some(member => {
    if (!member.enabled) return false;
    const direct = resolveDirect(member.directAgentAlias);
    return direct?.enabled && direct.type === 'dot' && antigravitySupportedModel(direct, member.model);
  }) ?? false;
}
