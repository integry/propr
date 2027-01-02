import type { AgentExecutionCapabilities, InstanceCatalogAgent, InstanceCatalogResponse } from '@propr/shared';
import type { AgentHealthResult } from '../../api/agentHealthApi';

import { knownAgentType } from '../../hooks/instanceCatalogReadiness';

const control = 'inline-flex min-h-11 items-center justify-center rounded-md px-4 py-2 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:opacity-50';
export const primary = control + ' bg-teal-700 text-white hover:bg-teal-800';
export const secondary = control + ' border border-slate-300 bg-white text-slate-800 hover:bg-slate-50';

export function hasConfiguredModel(agent: InstanceCatalogAgent): boolean {
  return !!agent?.enabled && typeof agent.defaultModel === 'string' && Array.isArray(agent.supportedModels) && agent.supportedModels.includes(agent.defaultModel);
}
export function checkableAgents(catalog: InstanceCatalogResponse) {
  return catalog.agents.filter((agent): agent is InstanceCatalogAgent & { id: string; defaultModel: string } =>
    hasConfiguredModel(agent) && knownAgentType(agent.type) && !!agent.id && (!agent.kind || agent.kind === 'direct') && !!agent.defaultModel);
}
export function configKey(agent: InstanceCatalogAgent | undefined) {
  return agent && JSON.stringify([agent.id, agent.alias, agent.type, agent.defaultModel, agent.supportedModels, agent.cliVersion]);
}

export function hasKnownRunner(agent: InstanceCatalogAgent, capabilities: AgentExecutionCapabilities) {
  if (!knownAgentType(agent.type)) return false;
  const assignment = capabilities.agents.find(config => config?.id === agent.id);
  if (!assignment?.runtime || assignment.typeSupported !== true || assignment.cliVersionRefusal) return false;
  const runtime = capabilities.runtimes.find(config => config?.runtime === assignment.runtime);
  return !!runtime && Array.isArray(runtime.agentTypes) && runtime.agentTypes.includes(agent.type);
}

export type CheckMessage = { ok: boolean; message: string };
export function explainCheck(agent: InstanceCatalogAgent, result: AgentHealthResult): CheckMessage {
  if (result.agentId !== agent.id) return { ok: false, message: 'Could not verify this account. Check again.' };
  if (result.status === 'ready') {
    if (agent.type === 'dot' && result.dotSetupChecks?.workerPolling !== 'verified') {
      return { ok: false, message: 'Dot is configured, but no recent worker check-in was verified.' };
    }
    return { ok: true, message: 'Agent check passed. You’ll review the repository and model before running any task.' };
  }
  if (result.status === 'preparing') return { ok: false, message: 'The runner is preparing the agent. Check again when it finishes.' };
  if (result.errorCode === 'auth_required') return { ok: false, message: 'This account needs a working login or key. Edit the agent, then check again.' };
  if (result.errorCode === 'runtime_unavailable' || result.errorCode === 'preparation_failed') return { ok: false, message: 'The agent runtime is unavailable. Connect or repair a runner before starting a task.' };
  if (result.errorCode === 'rate_limit') return { ok: false, message: 'This account is rate-limited. Choose another account or check again later.' };
  return { ok: false, message: 'Could not verify the agent. Check the runner and account, then try again.' };
}
