import { createContext, useContext } from 'react';
import { compareStableVersions, normalizeStableVersion } from '@propr/shared';
import type { ModelInventory } from '../../api/modelCatalogApi';
import type { AgentCliVersionState, AgentConfig } from '../../api/proprApi';
import type { ModelInfo } from '../../config/modelDefinitions';
import { agentRuntimeIds, type AgentFormData } from './agentCredentialSetupUtils';

export const CatalogInventoryContext = createContext<{
  agents?: ModelInventory;
  stateFor?: (id: string) => AgentCliVersionState | undefined;
}>({});

export function useCatalogInventory() { return useContext(CatalogInventoryContext); }

export function localEffectiveVersion(agent: AgentConfig | null, form: AgentFormData, runtime: string | undefined, state?: AgentCliVersionState) {
  if (!agent || form.type !== agent.type || runtime !== 'docker' || state?.agentId !== agent.id || state.type !== agent.type) return undefined;
  const saved = agentRuntimeIds(agent.runtime), draft = agentRuntimeIds(form.runtime);
  if (draft.length > 1 || JSON.stringify(saved) !== JSON.stringify(draft)) return undefined;
  return normalizeStableVersion(state.localCatalogVersion) ?? undefined;
}

export function useCatalogSelection(agent: AgentConfig | null, form: AgentFormData, runtime?: { runtime: string }) {
  const inventory = useCatalogInventory();
  return {
    catalogRows: inventory.agents?.[form.type],
    effectiveVersion: localEffectiveVersion(agent, form, runtime?.runtime, agent && inventory.stateFor ? inventory.stateFor(agent.id) : undefined),
  };
}

export function modelNeedsUpgrade(model: ModelInfo, effective?: string) {
  const minimum = normalizeStableVersion(model.minAgentVersion);
  return !!(minimum && effective && compareStableVersions(effective, minimum) < 0);
}
