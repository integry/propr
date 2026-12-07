import type { MoveDecision, RunningBuild, UpdateChannel } from '@propr/shared';
import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

/** `GET /api/admin/updates/channel`: the running build and the latest build on a channel (#4119). */
export interface UpdateChannelStatus {
  running: RunningBuild & { label: string };
  fly: { app: string; machineId: string; tokenConfigured: boolean } | null;
  plan: {
    runningLabel: string;
    channel: UpdateChannel;
    targetLabel?: string;
    decision: MoveDecision;
    appImage?: string;
    agentImage?: string;
    builtAt?: string;
    aheadBy?: number;
    compareUrl?: string;
  } | null;
  error?: string;
}

export interface UpdateChannelApplied {
  image: string;
  agentImage: string | null;
  previousImage: string | null;
  target?: string;
  message: string;
}

/** Refusals carry a readable `error` (migration explanation, missing token, …). */
async function handle(response: Response): Promise<void> {
  if ([400, 403, 409, 428, 502].includes(response.status)) {
    const body = await response.clone().json().catch(() => null) as { error?: unknown } | null;
    if (typeof body?.error === 'string') throw new Error(body.error);
  }
  await handleApiResponse(response);
}

export async function getUpdateChannel(channel?: UpdateChannel): Promise<UpdateChannelStatus> {
  const query = channel ? `?channel=${channel}` : '';
  const response = await apiFetch(`${API_BASE_URL}/api/admin/updates/channel${query}`, { credentials: 'include' });
  await handle(response);
  return response.json();
}

export async function applyUpdateChannel(input: { channel: UpdateChannel; confirm: boolean; token?: string }): Promise<UpdateChannelApplied> {
  const response = await apiFetch(`${API_BASE_URL}/api/admin/updates/channel`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: input.channel, confirm: input.confirm, ...(input.token ? { token: input.token } : {}) }),
  });
  await handle(response);
  return response.json();
}
