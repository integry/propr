/** Typed helpers for the synthetic-agent configuration endpoint. */

import { requireNonBlankId } from "../utils/identifiers.js";
import type { SyntheticAgentConfig } from "@propr/shared";
import { ApiClient, createApiClient } from "./client.js";

export interface SyntheticAgentsResponse {
  synthetic_agents: SyntheticAgentConfig[];
}

export interface SaveSyntheticAgentsResponse extends SyntheticAgentsResponse {
  success: boolean;
  warnings?: string[];
  committed?: boolean;
}

/** Lists the complete synthetic configuration document. */
export async function listSyntheticAgents(
  client?: ApiClient
): Promise<SyntheticAgentsResponse> {
  const apiClient = client ?? (await createApiClient());
  return (await apiClient.get<SyntheticAgentsResponse>(
    "/api/config/synthetic-agents"
  )).data;
}

/** Replaces the complete synthetic configuration document. */
export async function saveSyntheticAgents(
  syntheticAgents: SyntheticAgentConfig[],
  client?: ApiClient
): Promise<SaveSyntheticAgentsResponse> {
  const apiClient = client ?? (await createApiClient());
  return (await apiClient.post<SaveSyntheticAgentsResponse>(
    "/api/config/synthetic-agents",
    { body: { synthetic_agents: syntheticAgents } }
  )).data;
}

/** Deletes one synthetic agent by its stable ID or alias. */
export async function deleteSyntheticAgent(
  idOrAlias: string,
  client?: ApiClient
): Promise<SaveSyntheticAgentsResponse> {
  requireNonBlankId(idOrAlias, "Synthetic pool ID or alias");
  const apiClient = client ?? (await createApiClient());
  const current = await listSyntheticAgents(apiClient);
  const idMatch = current.synthetic_agents.find((pool) => pool.id === idOrAlias);
  const aliasMatch = current.synthetic_agents.find((pool) => pool.alias === idOrAlias);
  if (idMatch && aliasMatch && idMatch.id !== aliasMatch.id) {
    throw new Error(
      `Synthetic pool selector '${idOrAlias}' is ambiguous: it matches the ID of '${idMatch.alias}' and the alias of pool '${aliasMatch.id}'. Use a non-conflicting ID or alias.`
    );
  }
  const match = idMatch ?? aliasMatch;
  if (!match) throw new Error(`Synthetic pool '${idOrAlias}' not found`);
  return saveSyntheticAgents(
    current.synthetic_agents.filter((pool) => pool.id !== match.id),
    apiClient
  );
}
