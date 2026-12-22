import type { AgentType, CatalogModel } from '@propr/shared';
export type { CatalogModel } from '@propr/shared';
import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

export type ModelInventory = Partial<Record<AgentType, CatalogModel[]>>;
export interface CatalogStatus {
  installed: { revision: string; changedAt: string | null; source: 'bundled' | 'downloaded'; agents: ModelInventory; reconciledWithBundled?: boolean };
  available: { revision: string; changedAt: string } | null;
  check: 'current' | 'available' | 'unavailable';
}

const endpoint = () => `${API_BASE_URL}/api/config/agents/model-catalog`;

async function decodeCatalog(response: Response): Promise<CatalogStatus> {
  const data = await (await handleApiResponse(response)).json() as CatalogStatus | null;
  if (!data?.installed?.revision || !data.installed.agents || !['current', 'unavailable', 'available'].includes(data.check)
    || (data.check === 'available' && !data.available?.revision)) {
    throw new Error('The server did not return a model catalog.');
  }
  return data;
}

export async function readModelCatalog(signal: AbortSignal): Promise<CatalogStatus> {
  const response = await apiFetch(endpoint(), { credentials: 'include', signal });
  return decodeCatalog(response);
}

export async function applyModelCatalog(revision: string, signal: AbortSignal): Promise<CatalogStatus> {
  const response = await apiFetch(`${endpoint()}/apply`, {
    method: 'POST', credentials: 'include', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision }),
  });
  return decodeCatalog(response);
}
