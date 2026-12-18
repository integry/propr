import { AGENT_TYPES, toProprOpenCodeModelId, validateAgentType, type AgentConfig, type CliVersionType } from '@propr/core';
import {
  AGENT_RUNNER_ID_PATTERN,
  MANAGED_AGENT_CREDENTIALS_PREFIX,
  DOT_MODEL_ID,
  getManagedAgentConfigPath,
  getReasoningLevelsForAgentType,
  isAgentLoginSupported,
  isReasoningLevel,
  normalizePiModelId,
  normalizeDotSubagentDefaults,
} from '@propr/shared';

const ALIAS_REGEX = /^[a-z0-9-]+$/;
const VALID_CLI_VERSION_TYPES: CliVersionType[] = ['default', 'tag', 'specific', 'custom'];

export function normalizeAgentAlias(alias: string): string {
  return alias.trim();
}

/**
 * An agent's `runtime`: one runner id, or runner ids in order of preference
 * (an array, or a comma-separated string). Stored as a string for one runner
 * and as an array for several; blank leaves it unset (PROPR_AGENT_RUNTIME).
 * Values of another type are kept for validation to refuse.
 */
export function normalizeAgentRuntime(runtime: unknown): unknown {
  if (runtime === undefined || runtime === null) return undefined;
  const entries = typeof runtime === 'string' ? runtime.split(',') : Array.isArray(runtime) && runtime.every(entry => typeof entry === 'string') ? runtime as string[] : undefined;
  if (!entries) return runtime;
  const ids = [...new Set(entries.map(entry => entry.trim().toLowerCase()).filter(Boolean))];
  return ids.length === 0 ? undefined : ids.length === 1 ? ids[0] : ids;
}

/** The runner ids an agent's (normalized) `runtime` names, in order. */
export function agentRuntimeIds(agent: Pick<AgentConfig, 'runtime'>): string[] {
  const runtime = agent.runtime;
  return typeof runtime === 'string' ? [runtime] : Array.isArray(runtime) ? runtime : [];
}

/** Why an agent's `runtime` is malformed or names runners that do not exist, or null. `known` undefined skips the existence check. */
export function validateAgentRuntime(agent: AgentConfig, known?: readonly string[]): string | null {
  const runtime: unknown = agent.runtime;
  if (runtime === undefined) return null;
  if (typeof runtime !== 'string' && !(Array.isArray(runtime) && runtime.every(entry => typeof entry === 'string'))) {
    return `Agent '${agent.id}' has invalid 'runtime'. Must be a runner id or an ordered list of runner ids`;
  }
  const ids = agentRuntimeIds(agent);
  const malformed = ids.filter(id => !AGENT_RUNNER_ID_PATTERN.test(id));
  if (malformed.length) return `Agent '${agent.id}' has invalid runner id ${malformed.map(id => `'${id}'`).join(', ')} in 'runtime'`;
  if (!known) return null;
  const unknown = ids.filter(id => !known.includes(id));
  if (unknown.length) {
    return `Agent '${agent.id}' names unknown runner${unknown.length > 1 ? 's' : ''} ${unknown.map(id => `'${id}'`).join(', ')} in 'runtime'; available: ${[...new Set(known)].join(', ')}`;
  }
  return null;
}

function normalizeSupportedModel(agentType: AgentConfig['type'], model: string): string {
  const trimmed = model.trim();
  if (trimmed === 'default') return trimmed;
  if (agentType === 'opencode') return toProprOpenCodeModelId(trimmed);
  // Pi provider ids are lowercase wherever they are compared (login, credential check, --model).
  return agentType === 'pi' ? normalizePiModelId(trimmed) : trimmed;
}

function isAgentRecord(agent: unknown): agent is Record<string, unknown> {
  return typeof agent === 'object' && agent !== null;
}

export function normalizeAgentsConfig(agents: AgentConfig[]): AgentConfig[] {
  return agents.map(agent => {
    if (!isAgentRecord(agent)) {
      return agent;
    }
    const cliVersionType = typeof agent.cliVersionType === 'string' ? agent.cliVersionType : undefined;
    const modelReasoningLevels = isAgentRecord(agent.modelReasoningLevels) && !Array.isArray(agent.modelReasoningLevels)
      ? Object.fromEntries(Object.entries(agent.modelReasoningLevels).map(([model, level]) => [
          normalizeSupportedModel(agent.type, model),
          typeof level === 'string' ? level.trim().toLowerCase() : level
        ])) as AgentConfig['modelReasoningLevels']
      : agent.modelReasoningLevels;
    const runtime = normalizeAgentRuntime(agent.runtime);
    const rest: Partial<AgentConfig> = { ...agent };
    delete rest.runtime;
    return {
      ...rest as AgentConfig,
      ...(runtime === undefined ? {} : { runtime: runtime as AgentConfig['runtime'] }),
      alias: typeof agent.alias === 'string' ? normalizeAgentAlias(agent.alias) : agent.alias,
      cliVersion: cliVersionType === 'default' ? undefined : (typeof agent.cliVersion === 'string' ? agent.cliVersion.trim() : agent.cliVersion),
      defaultModel: typeof agent.defaultModel === 'string' ? normalizeSupportedModel(agent.type, agent.defaultModel) : agent.defaultModel,
      modelReasoningLevels,
      supportedModels: Array.isArray(agent.supportedModels)
        ? agent.supportedModels.map(model => typeof model === 'string' ? normalizeSupportedModel(agent.type, model) : model)
        : agent.supportedModels
    };
  });
}

export function validateAgentsConfig(agents: AgentConfig[], knownRunnerIds?: readonly string[]): string | null {
  if (!Array.isArray(agents)) return 'agents must be an array';
  const seenAliases = new Set<string>();
  for (const agent of agents) {
    const error = validateSingleAgent(agent, seenAliases) ?? (isAgentRecord(agent) ? validateAgentRuntime(agent, knownRunnerIds) : null);
    if (error) return error;
    seenAliases.add(normalizeAgentAlias(agent.alias));
  }
  return null;
}

function validateAgentBaseFields(agent: AgentConfig, normalizedAlias: string): string | null {
  if (!agent.id || typeof agent.id !== 'string') return `Agent missing required 'id' field`;
  const typeValidation = validateAgentType(agent.type);
  if (!typeValidation.ok) return `Agent '${agent.id}' has invalid type. Must be one of: ${AGENT_TYPES.join(', ')}`;
  if (!agent.alias || typeof agent.alias !== 'string') return `Agent '${agent.id}' missing required 'alias' field`;
  if (!normalizedAlias) return `Agent '${agent.id}' missing required 'alias' field`;
  if (!ALIAS_REGEX.test(normalizedAlias)) return `Agent '${agent.id}' has invalid alias '${agent.alias}'. Must match pattern ^[a-z0-9-]+$`;
  if (typeof agent.enabled !== 'boolean') return `Agent '${agent.id}' missing required 'enabled' field`;
  if (agent.dockerImage !== undefined && typeof agent.dockerImage !== 'string') return `Agent '${agent.id}' has invalid 'dockerImage'. Must be a string`;
  const pathError = agent.type === 'dot' ? null : validateLocalAgentPath(agent);
  if (pathError) return pathError;
  if (!Array.isArray(agent.supportedModels)) return `Agent '${agent.id}' missing required 'supportedModels' field`;
  if (!agent.supportedModels.every(model => typeof model === 'string' && model.trim().length > 0)) {
    return `Agent '${agent.id}' has invalid 'supportedModels'. Each supported model must be a non-empty string`;
  }
  return agent.type === 'dot' ? validateDotAgent(agent) : validateNoDotSubagentDefaults(agent);
}

function validateLocalAgentPath(agent: AgentConfig): string | null {
  if (!agent.configPath || typeof agent.configPath !== 'string') return `Agent '${agent.id}' missing required 'configPath' field`;
  if (
    agent.configPath === MANAGED_AGENT_CREDENTIALS_PREFIX
    || agent.configPath?.startsWith(`${MANAGED_AGENT_CREDENTIALS_PREFIX}/`)
  ) {
    if (!isAgentLoginSupported(agent.type)) {
      return `Agent '${agent.id}' type '${agent.type}' does not support ProPR-managed login credentials`;
    }
    let expectedPath: string;
    try {
      expectedPath = getManagedAgentConfigPath(agent.id, agent.type);
    } catch {
      return `Agent '${agent.id}' has an invalid id for a ProPR-managed credential path`;
    }
    if (agent.configPath !== expectedPath) {
      return `Agent '${agent.id}' has an invalid ProPR-managed credential path`;
    }
  }
  return null;
}

function validateNoDotSubagentDefaults(agent: AgentConfig): string | null {
  return agent.dotSubagentDefaults === undefined ? null : 'Only Dot agents accept dotSubagentDefaults.';
}

function validateDotAgent(agent: AgentConfig): string | null {
  if ((agent.runtime || agent.configPath || agent.dockerImage || agent.cliVersion || agent.cliVersionType || agent.cliVersionResolved || Object.keys(agent.envVars || {}).length)) return 'Dot does not support a runner, CLI, or local credentials';
  if (agent.configPath !== undefined && typeof agent.configPath !== 'string') return 'Dot does not accept a credential path';
  if ((agent.supportedModels.length !== 1 || agent.supportedModels[0] !== DOT_MODEL_ID || (agent.defaultModel && agent.defaultModel !== agent.supportedModels[0]))) return 'Dot requires its GPT-6.3 Astra model';
  try { normalizeDotSubagentDefaults(agent.dotSubagentDefaults); }
  catch (error) { return (error as Error).message; }
  return null;
}

function validateAgentCliVersion(agent: AgentConfig): string | null {
  if (agent.cliVersionType !== undefined && !VALID_CLI_VERSION_TYPES.includes(agent.cliVersionType)) {
    return `Agent '${agent.id}' has invalid cliVersionType '${String(agent.cliVersionType)}'. Must be one of: ${VALID_CLI_VERSION_TYPES.join(', ')}`;
  }
  if (agent.cliVersion !== undefined && typeof agent.cliVersion !== 'string') {
    return `Agent '${agent.id}' has invalid cliVersion. Must be a string`;
  }
  if (agent.cliVersionType === undefined && agent.cliVersion) {
    return `Agent '${agent.id}' cannot set cliVersion without cliVersionType`;
  }
  if (agent.cliVersionType === 'default' && agent.cliVersion) {
    return `Agent '${agent.id}' must not set cliVersion when cliVersionType is 'default'`;
  }
  if (agent.cliVersionType && agent.cliVersionType !== 'default' && !agent.cliVersion) {
    return `Agent '${agent.id}' missing required cliVersion for cliVersionType '${agent.cliVersionType}'`;
  }
  return null;
}

function validateAgentModelReasoningLevels(agent: AgentConfig): string | null {
  if (agent.modelReasoningLevels === undefined) return null;
  if (!isAgentRecord(agent.modelReasoningLevels) || Array.isArray(agent.modelReasoningLevels)) {
    return `Agent '${agent.id}' has invalid modelReasoningLevels. Must be an object`;
  }
  for (const [model, level] of Object.entries(agent.modelReasoningLevels)) {
    const supportedLevels = getReasoningLevelsForAgentType(agent.type, model);
    const normalizedLevel = typeof level === 'string' ? level : String(level);
    if (!model.trim() || !isReasoningLevel(normalizedLevel)) {
      return `Agent '${agent.id}' has invalid reasoning level '${String(level)}' for model '${model}'`;
    }
    if (!supportedLevels.includes(normalizedLevel)) {
      const supportedText = supportedLevels.length > 0 ? supportedLevels.join(', ') : 'none';
      return `Agent '${agent.id}' reasoning level '${normalizedLevel}' for model '${model}' is not supported by ${agent.type}. Supported levels: ${supportedText}`;
    }
  }
  return null;
}

function validateSingleAgent(agent: AgentConfig, seenAliases: Set<string>): string | null {
  if (!isAgentRecord(agent)) {
    return 'Each agent must be an object';
  }
  if (typeof agent.alias !== 'string') {
    const id = typeof agent.id === 'string' && agent.id ? agent.id : 'unknown';
    return `Agent '${id}' missing required 'alias' field`;
  }
  const normalizedAlias = normalizeAgentAlias(agent.alias);
  const baseFieldError = validateAgentBaseFields(agent, normalizedAlias);
  if (baseFieldError) return baseFieldError;
  const cliVersionError = validateAgentCliVersion(agent);
  if (cliVersionError) return cliVersionError;
  const reasoningLevelError = validateAgentModelReasoningLevels(agent);
  if (reasoningLevelError) return reasoningLevelError;
  if (seenAliases.has(normalizedAlias)) return `Duplicate agent alias '${normalizedAlias}' found`;
  return null;
}
