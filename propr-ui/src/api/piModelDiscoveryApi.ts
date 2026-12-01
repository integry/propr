import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

/** One model `pi --list-models` reported for the agent's own credentials. */
export interface PiDiscoveredModelEntry {
  /** ProPR model id, `pi-<provider>/<model>`. */
  id: string;
  provider: string;
  model: string;
  name: string;
  shortName: string;
  contextWindow?: number;
  maxOutput?: number;
  contextWindowLabel: string;
  thinking: boolean;
  images: boolean;
  githubLabel: string;
  inCatalog: boolean;
}

export interface PiCatalogModelCredentialState {
  id: string;
  provider: string;
  credentialed: boolean;
}

export interface PiModelDiscoveryResult {
  agentId: string;
  models: PiDiscoveredModelEntry[];
  providers: string[];
  /** Saved environment key names that listed providers depend on. */
  providerEnvKeys: Record<string, { names: string[]; requireAll?: true }>;
  catalog: PiCatalogModelCredentialState[];
  discoveredAt: string;
  expiresAt: string;
  cached: boolean;
}

/** Discovered models for a saved Pi agent; `refresh` asks Pi again instead of using the cache. */
export async function discoverPiModels(agentId: string, refresh = false): Promise<PiModelDiscoveryResult> {
  const base = `${API_BASE_URL}/api/agents/${encodeURIComponent(agentId)}/discovered-models`;
  const response = await apiFetch(refresh ? `${base}/refresh` : base, {
    method: refresh ? 'POST' : 'GET',
    credentials: 'include',
  });
  await handleApiResponse(response);
  return response.json();
}
