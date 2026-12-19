import {
  AGENT_DEFAULT_VERSIONS,
  computeContentHash,
  findAgentCliVersionConflicts,
  generateAgentBundleImageTag,
  getAgentCliVersionMatrix,
  readAgentRunnerDefinitions,
  registeredAgentRuntimes,
  resolveVersion,
} from '@propr/core';
import { BUILT_IN_AGENT_RUNNER_IDS } from '@propr/shared';
import type { AgentConfig, AgentType, CliVersionType } from '@propr/core';
import { normalizeDotSubagentDefaults } from '@propr/shared';
import { normalizeAgentsConfig, validateAgentsConfig } from './configHelpers.js';
import type { AgentPreparationDeps } from './configRoutesAgentsTypes.js';

export const AGENT_VERSION_LOOKUP_UNAVAILABLE_CODE = 'AGENT_VERSION_LOOKUP_UNAVAILABLE';
export const AGENT_RUNNER_LOOKUP_UNAVAILABLE = 'Could not verify runner IDs. Please try again.';

/**
 * Runner ids an agent may name: the built-in runners, kinds registered in this
 * process, and the operator-defined runners stored with the settings. Undefined
 * (no check) when the stored runners cannot be read; the launch still refuses
 * an unknown runner.
 */
async function knownAgentRunnerIds(): Promise<readonly string[] | undefined> {
  try {
    const stored = await readAgentRunnerDefinitions();
    return [...BUILT_IN_AGENT_RUNNER_IDS, ...registeredAgentRuntimes(), ...stored.map(runner => runner.id)];
  } catch {
    return undefined;
  }
}

export const DEFAULT_PREPARATION_DEPS: AgentPreparationDeps = {
  resolveVersion,
  computeContentHash,
  generateAgentBundleImageTag,
  knownAgentRunnerIds,
};

export function resolveDefaultAgentAlias(
  processedAgents: AgentConfig[],
  currentDefault: string | undefined,
  additionalEnabledAliases: Iterable<string> = [],
): string | undefined {
  const enabledAgents = processedAgents.filter(agent => agent.enabled);
  const enabledAliases = new Set(enabledAgents.map(agent => agent.alias));
  for (const alias of additionalEnabledAliases) enabledAliases.add(alias);
  if (currentDefault && enabledAliases.has(currentDefault)) return currentDefault;
  return enabledAgents.find(agent => agent.type !== 'dot')?.alias;
}

function requiresExplicitVersionSpec(versionType: CliVersionType): boolean {
  return versionType === 'tag' || versionType === 'specific' || versionType === 'custom';
}

function hasVersionSpec(versionSpec: string | undefined): boolean {
  return typeof versionSpec === 'string' && versionSpec.trim().length > 0;
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENETDOWN',
  'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
]);

function hasTransientNetworkCode(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && TRANSIENT_NETWORK_ERROR_CODES.has(candidate.code)) return true;
    current = candidate.cause;
  }
  return false;
}

function classifyVersionResolutionError(error: unknown): { code?: string; publicMessage: string; status: number } {
  const message = error instanceof Error ? error.message : 'Unknown version resolution error';
  if (hasTransientNetworkCode(error)
      || /\b(?:fetch failed|network (?:error|failure|timeout)|request timed out|EAI_AGAIN|ECONN(?:ABORTED|REFUSED|RESET)|ENET(?:DOWN|UNREACH)|ENOTFOUND|ETIMEDOUT)\b/i.test(message)) {
    return {
      code: AGENT_VERSION_LOOKUP_UNAVAILABLE_CODE,
      publicMessage: 'Agent version lookup is temporarily unavailable',
      status: 502,
    };
  }
  if (message.startsWith('NPM registry returned ')
      || message.startsWith('PyPI request failed ')
      || message.startsWith('PyPI request timed out ')) {
    return {
      code: AGENT_VERSION_LOOKUP_UNAVAILABLE_CODE,
      publicMessage: 'Agent version lookup is temporarily unavailable',
      status: 502,
    };
  }
  if (message.startsWith('Version spec required')
      || message.startsWith('Unknown tag ')
      || message.includes('not found for package')) {
    return { publicMessage: message, status: 400 };
  }
  return { publicMessage: 'Agent version resolution failed', status: 500 };
}

async function validatePreparedAgentConfigurations(
  agents: AgentConfig[], deps: AgentPreparationDeps, requireKnownRunners: boolean,
): Promise<{ error: string; status: number } | undefined> {
  const needsRunnerInventory = agents.some(agent => agent?.runtime !== undefined);
  const knownRunnerIds = needsRunnerInventory ? await deps.knownAgentRunnerIds?.() : undefined;
  if (requireKnownRunners && needsRunnerInventory && !knownRunnerIds) return { status: 503, error: AGENT_RUNNER_LOOKUP_UNAVAILABLE };
  const validationError = validateAgentsConfig(agents, knownRunnerIds);
  return validationError ? { status: 400, error: validationError } : undefined;
}

export async function prepareAgentsUpdate(
  agents: unknown,
  preparationDeps: AgentPreparationDeps = DEFAULT_PREPARATION_DEPS,
  requireKnownRunners = false,
): Promise<{ code?: string; error?: string; processedAgents?: AgentConfig[]; status?: number }> {
  if (!Array.isArray(agents)) {
    return { error: 'agents must be an array', status: 400 };
  }
  const normalizedAgents = normalizeAgentsConfig(agents);
  const invalid = await validatePreparedAgentConfigurations(normalizedAgents, preparationDeps, requireKnownRunners);
  if (invalid) return invalid;

  const processedAgents: AgentConfig[] = [];
  for (const agent of normalizedAgents) {
    const processedAgent = { ...agent };
    const agentType = agent.type as AgentType;
    if (agent.type === 'dot') {
      const defaults = normalizeDotSubagentDefaults(agent.dotSubagentDefaults);
      if (defaults) processedAgent.dotSubagentDefaults = defaults;
      else delete processedAgent.dotSubagentDefaults;
      processedAgents.push(processedAgent);
      continue;
    }
    if (!agent.enabled) {
      // Disabled agents do not affect the unified bundle. Preserve a previously
      // resolved version when available and avoid making unrelated settings
      // writes depend on registry availability for an inactive agent.
      processedAgent.cliVersionResolved ||= AGENT_DEFAULT_VERSIONS[agentType];
      processedAgents.push(processedAgent);
      continue;
    }
    if (agent.cliVersionType) {
      const versionType = agent.cliVersionType as CliVersionType;
      if (requiresExplicitVersionSpec(versionType) && !hasVersionSpec(agent.cliVersion)) {
        return {
          error: `Failed to resolve version for agent '${agent.alias}': version spec is required for ${versionType} version type`,
          status: 400,
        };
      }
      try {
        processedAgent.cliVersionResolved = await preparationDeps.resolveVersion(
          agentType,
          versionType,
          agent.cliVersion,
        );
      } catch (versionError) {
        console.error('Failed to resolve agent version', { agentAlias: agent.alias, error: versionError });
        const { code, publicMessage, status } = classifyVersionResolutionError(versionError);
        return {
          ...(code ? { code } : {}),
          error: `Failed to resolve version for agent '${agent.alias}': ${publicMessage}`,
          status,
        };
      }
    } else {
      processedAgent.cliVersionType = 'default';
      processedAgent.cliVersionResolved = AGENT_DEFAULT_VERSIONS[agentType];
    }
    processedAgents.push(processedAgent);
  }

  const localAgents = processedAgents.filter(agent => agent.type !== 'dot');
  const versionConflicts = findAgentCliVersionConflicts(localAgents);
  if (versionConflicts.length > 0) {
    const details = versionConflicts
      .map(conflict => `${conflict.agentType} (${conflict.aliases.join(', ')}: ${conflict.versions.join(' vs ')})`)
      .join('; ');
    return {
      error: `Conflicting CLI versions for the unified agent image: ${details}. Enabled agents of the same type must use the same CLI version.`,
      status: 400,
    };
  }

  if (localAgents.length === 0) return { processedAgents };
  try {
    const bundleImage = preparationDeps.generateAgentBundleImageTag(
      getAgentCliVersionMatrix(localAgents),
      preparationDeps.computeContentHash(),
    );
    for (const agent of localAgents) agent.dockerImage = bundleImage;
  } catch (error) {
    console.error('Failed to derive managed agent image:', error);
    return {
      error: 'Failed to derive managed agent image',
      status: 500,
    };
  }

  return { processedAgents };
}

export async function loadProcessedAgents(
  agents: AgentConfig[],
  providedProcessedAgents?: AgentConfig[],
  preparationDeps: AgentPreparationDeps = DEFAULT_PREPARATION_DEPS,
): Promise<{ code?: string; error?: string; processedAgents?: AgentConfig[]; status?: number }> {
  if (providedProcessedAgents) return { processedAgents: providedProcessedAgents };
  const prepared = await prepareAgentsUpdate(agents, preparationDeps);
  if (prepared.error || !prepared.processedAgents) {
    return prepared.error
      ? prepared
      : { status: 500, error: 'Failed to prepare agent configuration update' };
  }
  return { processedAgents: prepared.processedAgents };
}
