import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

import type { AccountGroupProvider } from '@propr/shared';
export type SwitchingProvider = AccountGroupProvider;
const path = () => `${API_BASE_URL}/api/config/provider-account-groups`;

export interface GroupCoverage { accountIds: string[]; models: Record<string, number> }
export interface GroupSettings { providers: string[]; coverage?: Partial<Record<SwitchingProvider, GroupCoverage>> }
async function providers(response: Response): Promise<GroupSettings> {
  const data = await (await handleApiResponse(response)).json();
  if (!Array.isArray(data?.providers) || !data.providers.every((p: unknown) => typeof p === 'string')) {
    throw new Error('The server did not return account switching settings.');
  }
  const coverage = data.coverage;
  if (coverage !== undefined && (!coverage || typeof coverage !== 'object' || Array.isArray(coverage) ||
    !Object.values(coverage).every((entry: unknown) => {
      const row = entry as GroupCoverage | null;
      return row && Array.isArray(row.accountIds) && row.accountIds.every(id => typeof id === 'string') &&
        row.models && typeof row.models === 'object' && !Array.isArray(row.models) &&
        Object.values(row.models).every(count => Number.isSafeInteger(count) && count >= 0);
    }))) throw new Error('The server did not return valid account coverage.');
  return { providers: data.providers, coverage };
}

export async function readAccountGroups(signal: AbortSignal) {
  return providers(await apiFetch(path(), { credentials: 'include', signal }));
}

export async function saveAccountGroup(provider: SwitchingProvider, enabled: boolean, signal: AbortSignal) {
  return providers(await apiFetch(`${path()}/${provider}`, {
    method: 'PUT', credentials: 'include', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  }));
}
