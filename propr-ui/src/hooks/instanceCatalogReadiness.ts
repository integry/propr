import { AGENT_TYPES, type AgentType, type InstanceCatalogAgent, type InstanceCatalogRepository, type InstanceCatalogResponse } from '@propr/shared';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const optionalText = (value: unknown) => value === undefined || nonempty(value);
export const knownAgentType = (value: unknown): value is AgentType => AGENT_TYPES.some(type => type === value);

function validAgent(value: unknown): value is InstanceCatalogAgent {
  return record(value) && nonempty(value.alias) && value.enabled === true
    && Array.isArray(value.supportedModels) && value.supportedModels.every(nonempty)
    && optionalText(value.id) && optionalText(value.defaultModel) && optionalText(value.cliVersion)
    && (value.kind === undefined || ['direct', 'synthetic', 'provider_group'].some(kind => kind === value.kind))
    && (value.type === undefined || knownAgentType(value.type));
}
function validRepository(value: unknown): value is InstanceCatalogRepository {
  return record(value) && nonempty(value.name) && value.enabled === true
    && optionalText(value.alias) && optionalText(value.baseBranch)
    && (value.notificationsEnabled === undefined || typeof value.notificationsEnabled === 'boolean');
}

/** Unknown or partial responses must not be interpreted as a fresh workspace. Legacy optional identities are allowed. */
export function validReadinessCatalog(value: unknown): value is InstanceCatalogResponse {
  return record(value) && Array.isArray(value.agents) && value.agents.every(validAgent)
    && Array.isArray(value.repositories) && value.repositories.every(validRepository)
    && optionalText(value.defaultAgentAlias);
}
