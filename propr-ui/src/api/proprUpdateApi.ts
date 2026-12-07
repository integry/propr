import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

/** `GET /api/admin/updates`: the running and latest ProPR version, and the Fly self-update state (#4118). */
export interface ProprRelease {
  version: string;
  releaseNotesUrl: string;
  publishedAt: string | null;
}

export type FlyUpdatePhase = 'restarting' | 'completed' | 'failed' | 'rolling_back' | 'rolled_back' | 'replaced';

export interface FlyUpdateRecord {
  phase: FlyUpdatePhase;
  action?: 'update' | 'rollback';
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  startedAt: string;
  finishedAt?: string;
  message?: string;
}

export interface ProprUpdateStatus {
  enabled: boolean;
  disabledReason: string | null;
  currentVersion: string;
  latest: ProprRelease | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  error: string | null;
  fly: {
    supported: boolean;
    reason: string | null;
    app: string | null;
    machineId: string | null;
    imageRef: string | null;
    dashboardLaunch: boolean;
    token: { configured: boolean; sources: Array<'fly_secret' | 'volume' | 'idle_stop_token'> };
    lastUpdate: FlyUpdateRecord | null;
    /** The image a rollback would switch back to; null when none is outstanding. */
    rollbackImage: string | null;
    pinNote: string;
  };
}

export interface FlyUpdateAccepted {
  update: FlyUpdateRecord;
  pinNote: string;
}

/** A refusal the update page acts on: running work to confirm, a token to ask for. */
export class ProprUpdateError extends Error {
  constructor(message: string, readonly code: string, readonly status: number, readonly blockers: Array<{ signal: string; detail: string }> | null = null) {
    super(message);
    this.name = 'ProprUpdateError';
  }
}

const UPDATE_ERROR_CODES = new Set([
  'NOT_FLY', 'AIR_GAPPED', 'NO_RELEASE', 'INVALID_TARGET', 'RUNNING_WORK', 'TOKEN_REQUIRED', 'TOKEN_INSUFFICIENT',
  'NOT_PROPR_IMAGE', 'IMAGE_NOT_FOUND', 'REGISTRY_UNAVAILABLE', 'NO_ROLLBACK_IMAGE', 'FLY_API_FAILED',
]);

async function readUpdateResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const data = await response.clone().json().catch(() => null) as { error?: string; code?: string; blockers?: Array<{ signal: string; detail: string }> | null } | null;
    if (data?.code && UPDATE_ERROR_CODES.has(data.code)) {
      throw new ProprUpdateError(data.error ?? 'The update was refused', data.code, response.status, data.blockers ?? null);
    }
  }
  await handleApiResponse(response);
  return response.json() as Promise<T>;
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  credentials: 'include',
  headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export async function getProprUpdateStatus(): Promise<ProprUpdateStatus> {
  return readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates`, { credentials: 'include' }));
}

export async function checkProprUpdateNow(): Promise<ProprUpdateStatus> {
  return readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates/check`, json('POST')));
}

export async function saveFlyUpdateToken(token: string): Promise<ProprUpdateStatus> {
  return readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates/fly/token`, json('PUT', { token })));
}

export async function startFlyUpdate(input: { version?: string; confirmRunningWork?: boolean }): Promise<FlyUpdateAccepted> {
  return readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates/fly`, json('POST', input)));
}

export async function rollbackFlyUpdate(input: { confirmRunningWork?: boolean } = {}): Promise<FlyUpdateAccepted> {
  return readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates/fly/rollback`, json('POST', input)));
}

/**
 * The version the instance runs, or null while it does not answer
 * (restarting). Read from `GET /api/admin/updates` rather than `/health`: a
 * Connect tunnel only routes `/api/*` and `/socket.io/*`, so `/health` is not
 * reachable through the hosted UI. A refusal is not acted on (no sign-in
 * redirect) while the Machine restarts; the next poll tries again.
 */
export async function readRunningVersion(): Promise<string | null> {
  try {
    const response = await apiFetch(`${API_BASE_URL}/api/admin/updates`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = await response.json() as { currentVersion?: unknown };
    return typeof body.currentVersion === 'string' ? body.currentVersion : null;
  } catch {
    return null;
  }
}
