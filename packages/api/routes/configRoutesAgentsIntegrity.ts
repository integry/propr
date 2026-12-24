import { isStockDotAgent, type AgentConfig } from '@propr/core';
import { findSyntheticReferencesToDirectAgent, GROUPABLE_ACCOUNT_PROVIDERS, reservedAccountAlias, validateSyntheticAgentReferences, type SyntheticAgentConfig } from '@propr/shared';
import type { ApplyAgentsUpdateResult } from './configRoutesAgentsTypes.js';

export function validateDirectAgentUpdateIntegrity(
  previousAgents: AgentConfig[],
  processedAgents: AgentConfig[],
  syntheticAgents: SyntheticAgentConfig[],
): ApplyAgentsUpdateResult | undefined {
  if (processedAgents.some(agent => GROUPABLE_ACCOUNT_PROVIDERS.some(provider => agent.id === `provider-accounts/${provider}`)
    && !previousAgents.some(old => old.id === agent.id))) {
    return { status: 409, body: { error: 'This ID is reserved for automatic provider account routing. Choose another account ID.' } };
  }
  if (processedAgents.some(agent => reservedAccountAlias(agent.alias) && !previousAgents.some(old => old.id === agent.id && old.alias === agent.alias))) {
    return { status: 409, body: { error: 'This alias is reserved for automatic provider account routing. Choose another alias.' } };
  }
  const proposedAliases = new Set(processedAgents.map(agent => agent.alias));
  const removalConflicts = previousAgents.flatMap(agent => {
    if (proposedAliases.has(agent.alias)) return [];
    const references = findSyntheticReferencesToDirectAgent(syntheticAgents, agent.alias);
    return references.length > 0 ? [{ alias: agent.alias, references }] : [];
  });
  if (removalConflicts.length > 0) {
    const details = removalConflicts
      .map(conflict => `Direct agent '${conflict.alias}' is referenced by ${conflict.references.join(', ')}`)
      .join('; ');
    return {
      status: 409,
      body: { error: `${details}. Remove those synthetic pool members before deleting the direct agent.` },
    };
  }

  const referenceValidation = validateSyntheticAgentReferences(syntheticAgents, processedAgents);
  return referenceValidation.errors.length > 0
    ? { status: 400, body: { error: referenceValidation.errors.join('; ') } }
    : undefined;
}

export function disableRemovedStockDotAgent(previousAgents: AgentConfig[], processedAgents: AgentConfig[]): ApplyAgentsUpdateResult | undefined {
  const stock = previousAgents.find(isStockDotAgent);
  if (!stock || processedAgents.some(agent => agent.id === stock.id)) return;
  if (processedAgents.some(agent => agent.alias === stock.alias)) {
    return { status: 409, body: { error: 'Disable the stock Dot agent before reusing its alias.' } };
  }
  // Persist the disabled row so it isn't generated again on the next configuration read.
  processedAgents.push({ ...stock, enabled: false });
}
