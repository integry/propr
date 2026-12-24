import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

import type { AccountGroupProvider } from '@propr/shared';
export type SwitchingProvider = AccountGroupProvider;
const path = () => `${API_BASE_URL}/api/config/provider-account-groups`;

async function providers(response: Response): Promise<string[]> {
  const data = await (await handleApiResponse(response)).json();
  if (!Array.isArray(data?.providers) || !data.providers.every((p: unknown) => typeof p === 'string')) {
    throw new Error('The server did not return account switching settings.');
  }
  return data.providers;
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
