import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

export type DotWakeEmailInput = { enabled: boolean; recipient: string };
export type DotWakeWorker = DotWakeEmailInput & { connectionId: string; generation: string; label: string };
export type DotWakeEmailSettings = DotWakeEmailInput & { relayConfigured: boolean; sender: string | null; workers?: DotWakeWorker[] };

const endpoint = () => `${API_BASE_URL}/api/config/agents/dot/wake-email`;

export async function getDotWakeEmail(signal: AbortSignal): Promise<DotWakeEmailSettings> {
  const response = await apiFetch(endpoint(), { credentials: 'include', signal });
  return (await handleApiResponse(response)).json();
}

export async function putDotWakeEmail(settings: DotWakeEmailInput | DotWakeWorker, signal: AbortSignal): Promise<void> {
  await handleApiResponse(await apiFetch(endpoint(), {
    method: 'PUT', credentials: 'include', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  }));
}
