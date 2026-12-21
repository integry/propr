import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

/** `GET /api/admin/sprites`: the Sprites this instance created (`propr-<marker>-*`). */
export interface InstanceSprites {
  configured: boolean;
  tokenSource?: 'settings' | 'environment' | 'none';
  fallbackChanged?: 'changed' | 'removed';
  prefix: string | null;
  count: number;
  busy: number;
  capacity?: SpriteCapacity;
  version?: 1 | 2;
  versionUnavailable?: true;
  sprites: Array<{ name: string; status: string | null; createdAt: string | null }>;
}

export interface SpriteCapacity {
  poolSize: number;
  maxPoolSize: number;
  workerConcurrency: number;
}

export interface InstanceSpritesRemoved {
  deleted: number;
  failed: string[];
}

/** Sprites API errors carry token-free messages for the runtime settings UI. */
async function handle(response: Response): Promise<void> {
  if ([400, 409, 502, 503].includes(response.status)) {
    const body = await response.clone().json().catch(() => null) as { error?: unknown; failed?: unknown } | null;
    if (typeof body?.error === 'string') {
      const failed = Array.isArray(body.failed) && body.failed.length ? `: ${body.failed.join(', ')}` : '';
      throw new Error(`${body.error}${failed}`);
    }
  }
  await handleApiResponse(response);
}

export async function getInstanceSprites(): Promise<InstanceSprites> {
  const response = await apiFetch(`${API_BASE_URL}/api/admin/sprites`, { credentials: 'include' });
  await handle(response);
  return response.json();
}

/** Removes every Sprite of this instance; `count` is the number the administrator confirmed. */
export async function removeInstanceSprites(count: number): Promise<InstanceSpritesRemoved> {
  const response = await apiFetch(`${API_BASE_URL}/api/admin/sprites/remove`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ count }),
  });
  await handle(response);
  return response.json();
}

export async function updateSpriteCapacity(poolSize: number): Promise<SpriteCapacity> {
  const response = await apiFetch(`${API_BASE_URL}/api/admin/sprites/capacity`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ poolSize }),
  });
  await handle(response);
  return response.json();
}

export async function updateSpriteVersion(version: 1 | 2): Promise<{ version: 1 | 2 }> {
  const response = await apiFetch(`${API_BASE_URL}/api/admin/sprites/version`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version }),
  });
  await handle(response);
  return response.json();
}

export async function saveSpriteToken(token: string | null): Promise<{ source: 'settings' | 'environment' | 'none'; organization?: string; free?: number }> {
  const response = await apiFetch(`${API_BASE_URL}/api/admin/sprites/token`, {
    method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  await handle(response);
  return response.json();
}
