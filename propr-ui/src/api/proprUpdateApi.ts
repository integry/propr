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
  rolledBackAt?: string;
  /** Set when the rollback guard rolled the update back by itself. */
  automaticRollback?: { reason: string; at: string };
  /** Where the database the rollback replaced is kept on the volume. */
  keptDatabase?: string;
}

/** Whether a move between builds is allowed by git ancestry (#4119): the target must contain the running commit. */
export interface ChannelMove {
  target: string;
  allowed: boolean;
  problem: { code: 'same_version' | 'not_a_version' | 'not_descendant' | 'dev_not_in_release'; message: string } | null;
  /** Commits the target is ahead of the running build. */
  aheadBy: number;
  compareUrl: string;
}

/** The development channel: the latest nightly build of main and the moves git ancestry allows. */
export interface DevChannelStatus {
  enabled: boolean;
  latest: { version: string; sha: string; builtAt: string | null } | null;
  /** The move from the running build to `latest`. */
  move: ChannelMove | null;
  /** On a development build: the move to the latest stable release. */
  stableMove: ChannelMove | null;
  /** What an administrator confirms before moving to a development build. */
  warning: string;
  checkedAt: string | null;
  error: string | null;
}

export type UpdateChannel = 'stable' | 'dev';

export interface ProprUpdateStatus {
  enabled: boolean;
  disabledReason: string | null;
  /** `X.Y.Z`, or `dev-<full sha>` on a development build. */
  currentVersion: string;
  /** What the running image was built from (absent from instances older than #4119). */
  build?: { channel: UpdateChannel; packageVersion: string; sha: string | null; builtAt: string | null; label: string };
  /** The development channel; null (or absent) when not offered. */
  dev?: DevChannelStatus | null;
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
    /** What rolling back to `rollbackImage` does to the database; null without one. */
    rollbackDatabase: FlyRollbackDatabase | null;
    pinNote: string;
  };
  /**
   * What a restart would interrupt, from the idle detector's current status:
   * shown as a warning before an update or rollback, which does not wait for
   * it. Null when no recent status is published.
   */
  runningWork?: { running: IdleWork[]; unreadable: IdleWork[]; checkedAt: string } | null;
}

/** One kind of work the idle detector saw (`1 active agent run`). */
export interface IdleWork { signal: string; detail: string }

/**
 * What a rollback does to the database (#4118): nothing, restore the copy
 * taken before the running version migrated it (discarding later changes), or
 * nothing it can: that copy is missing (`unavailable`), or what the running
 * version applied is unknown (`unknown`); both refuse the rollback.
 */
export type FlyRollbackDatabase =
  | { kind: 'compatible' }
  | { kind: 'restore'; snapshotTakenAt: string; migrations: string[] }
  | { kind: 'unavailable'; migrations: string[] }
  | { kind: 'unknown'; reason: string };

export interface FlyUpdateAccepted {
  update: FlyUpdateRecord;
  /**
   * For a rollback the instance started: the guard Machine that watches it,
   * whose status says how it ended also when the image rolled back to
   * predates `GET /api/admin/updates` (see {@link readGuardRollback}).
   */
  guard?: FlyRollbackGuard | null;
  pinNote: string;
}

/**
 * The rollback guard an update starts (#4118): a short-lived Machine on the
 * previous image that can roll the instance back while the new image does not
 * come up, when the instance's own rollback endpoint is unreachable.
 */
export interface FlyRollbackGuard {
  machineId: string;
  url: string;
  key: string;
  expiresAt: string;
}

export interface FlyUpdateStarted extends FlyUpdateAccepted {
  guard: FlyRollbackGuard | null;
}

/** An update checked and guarded but not started: keep `guard` before starting it. */
export interface FlyUpdatePrepared {
  operationId: string;
  plan: { fromImage: string; toImage: string; fromVersion: string | null; toVersion: string };
  guard: FlyRollbackGuard | null;
  expiresAt: string;
  pinNote: string;
}

/**
 * A rollback checked and watched but not started: keep `guard` before
 * starting it. The answer to the start may never arrive, and the image
 * rolled back to may predate every endpoint that could say it is up.
 */
export interface FlyRollbackPrepared {
  operationId: string;
  plan: { fromImage: string; toImage: string; fromVersion: string | null; toVersion: string | null };
  guard: FlyRollbackGuard | null;
  expiresAt: string;
  pinNote: string;
}

/**
 * The code of a restart request (start, rollback) the instance gave no answer
 * of its own to: the connection dropped, it timed out, or the Fly proxy (or
 * the guard) answered for it. Fly stops the instance as it accepts the
 * switch, so the request may well have been applied: wait for the version.
 */
export const NO_ANSWER = 'NO_ANSWER';
/** Longer than the instance may take to read the Machine and ask Fly to switch. */
const RESTART_REQUEST_TIMEOUT_MS = 4 * 60_000;

/** A refusal the update page acts on: a database restore to confirm, a token to ask for. */
export class ProprUpdateError extends Error {
  constructor(message: string, readonly code: string, readonly status: number, readonly blockers: Array<{ signal: string; detail: string }> | null = null) {
    super(message);
    this.name = 'ProprUpdateError';
  }
}

const UPDATE_ERROR_CODES = new Set([
  'NOT_FLY', 'AIR_GAPPED', 'NO_RELEASE', 'INVALID_TARGET', 'RESTART_IN_PROGRESS', 'TOKEN_REQUIRED', 'TOKEN_INSUFFICIENT',
  'NOT_PROPR_IMAGE', 'IMAGE_NOT_FOUND', 'REGISTRY_UNAVAILABLE', 'NO_ROLLBACK_IMAGE', 'ROLLBACK_GUARD_FAILED', 'FLY_API_FAILED',
  'UPDATE_NOT_PREPARED', 'MACHINE_CHANGED', 'DATABASE_RESTORE_REQUIRED', 'DATABASE_INCOMPATIBLE',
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

/**
 * A request that restarts the instance when it is applied. Without an answer
 * of the instance's own it throws {@link NO_ANSWER}: unlike a refusal, it
 * says nothing about whether the restart happens.
 */
async function sendRestartRequest<T>(url: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await apiFetch(url, { ...init, signal: AbortSignal.timeout(RESTART_REQUEST_TIMEOUT_MS) });
  } catch (error) {
    throw new ProprUpdateError(`The instance did not answer (${(error as Error).message}); it may be restarting.`, NO_ANSWER, 0);
  }
  if (response.status >= 500) {
    const data = await response.clone().json().catch(() => null) as { code?: unknown } | null;
    if (typeof data?.code !== 'string' || !UPDATE_ERROR_CODES.has(data.code)) {
      void response.body?.cancel().catch(() => undefined);
      throw new ProprUpdateError(`The instance did not answer (HTTP ${response.status}); it may be restarting.`, NO_ANSWER, response.status);
    }
  }
  return readUpdateResponse<T>(response);
}

/** Checks the update and starts its rollback guard; nothing restarts yet. */
export async function prepareFlyUpdate(input: { version?: string; channel?: UpdateChannel; confirmDevelopment?: boolean }): Promise<FlyUpdatePrepared> {
  return readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates/fly/prepare`, json('POST', input)));
}

/** Switches the Machine for a prepared update; its answer may never arrive (code {@link NO_ANSWER}). */
export async function startFlyUpdate(input: { operationId: string }): Promise<FlyUpdateStarted> {
  return sendRestartRequest(`${API_BASE_URL}/api/admin/updates/fly`, json('POST', input));
}

/** Drops a prepared update or rollback the administrator did not go on with, and its guard. */
export async function cancelFlyUpdate(operationId: string): Promise<void> {
  await readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates/fly/prepare?operationId=${encodeURIComponent(operationId)}`, json('DELETE')));
}

/** Checks a rollback and starts the guard that watches it; nothing restarts yet. */
export async function prepareFlyRollback(input: { restoreDatabase?: boolean } = {}): Promise<FlyRollbackPrepared> {
  return readUpdateResponse(await apiFetch(`${API_BASE_URL}/api/admin/updates/fly/rollback/prepare`, json('POST', input)));
}

/** Starts a rollback (the prepared one `operationId` names); its answer may never arrive (code {@link NO_ANSWER}). */
export async function rollbackFlyUpdate(input: { operationId?: string; restoreDatabase?: boolean } = {}): Promise<FlyUpdateAccepted> {
  return sendRestartRequest(`${API_BASE_URL}/api/admin/updates/fly/rollback`, json('POST', input));
}

/**
 * Roll back through the update's guard Machine: it answers at the app's Fly
 * address while the instance is down (`fly-force-instance-id` routes to it),
 * authorized by the one-time key the update returned. Code `UPDATE_RUNNING`
 * means the instance came up after all, so its own rollback applies.
 */
export async function rollbackThroughGuard(guard: FlyRollbackGuard): Promise<FlyUpdateAccepted> {
  let response: Response;
  try {
    response = await fetch(`${guard.url}/api/updates/fly/guard/rollback`, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'fly-force-instance-id': guard.machineId },
      body: JSON.stringify({ key: guard.key }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new ProprUpdateError(`The rollback guard at ${guard.url} could not be reached: ${(error as Error).message}`, 'GUARD_UNREACHABLE', 0);
  }
  const data = await response.json().catch(() => null) as { error?: string; code?: string; update?: FlyUpdateRecord } | null;
  if (!response.ok || !data?.update) {
    throw new ProprUpdateError(data?.error ?? `The rollback guard answered HTTP ${response.status}`, data?.code ?? 'GUARD_FAILED', response.status);
  }
  return { update: data.update, pinNote: '' };
}

/**
 * How a rollback stands, from the guard Machine that ran or watches it (#4118):
 * read from the Machines API and the instance's /health answering, so it
 * holds for an image rolled back to that predates every update endpoint and
 * the version in /health. Null while the guard cannot be reached or read the Machine.
 */
export type GuardRollbackStatus =
  | { phase: 'rolling_back'; image: string | null; automatic?: string }
  | { phase: 'rolled_back'; image: string; automatic?: string }
  | { phase: 'failed'; image: string | null; message: string; automatic?: string };

/**
 * The update an update's guard watches (#4118): whether the Machine switched,
 * how often the new version exited, and the automatic rollback it schedules
 * (`close`: show its countdown). A guard that only watches a rollback reports
 * no automatic rollback.
 */
export interface GuardUpdateStatus {
  switched: boolean;
  instanceUp: boolean;
  exits: number;
  autoRollback: { reason: string; dueInMs: number; close: boolean } | null;
  extended: boolean;
  canKeepWaiting: boolean;
  /** The terminal fallback, `propr deploy fly --update --rollback --app <app>`. */
  cli: string;
}

export interface GuardStatus {
  rollback: GuardRollbackStatus | null;
  update: GuardUpdateStatus | null;
}

const guardRequest = (guard: FlyRollbackGuard, path: string, timeoutMs: number) => fetch(`${guard.url}/api/updates/fly/guard/${path}`, {
  method: 'POST',
  credentials: 'omit',
  cache: 'no-store',
  headers: { 'Content-Type': 'application/json', 'fly-force-instance-id': guard.machineId },
  body: JSON.stringify({ key: guard.key }),
  signal: AbortSignal.timeout(timeoutMs),
});

/** Everything an update's guard says (the rollback and the update); null while it cannot be reached or read the Machine. */
export async function readGuardStatus(guard: FlyRollbackGuard): Promise<GuardStatus | null> {
  try {
    const response = await guardRequest(guard, 'rollback/status', 10_000);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = await response.json() as { rollback?: GuardRollbackStatus | null; update?: GuardUpdateStatus | null };
    const phase = data.rollback?.phase;
    const rollback = phase === 'rolling_back' || phase === 'rolled_back' || phase === 'failed' ? data.rollback as GuardRollbackStatus : null;
    return { rollback, update: data.update && typeof data.update === 'object' ? data.update : null };
  } catch {
    return null;
  }
}

/** [Keep waiting]: asks an update's guard to move its automatic rollback 10 minutes later (once). */
export async function keepWaitingThroughGuard(guard: FlyRollbackGuard): Promise<void> {
  let response: Response;
  try {
    response = await guardRequest(guard, 'keep-waiting', 15_000);
  } catch (error) {
    throw new ProprUpdateError(`The rollback guard at ${guard.url} could not be reached: ${(error as Error).message}`, 'GUARD_UNREACHABLE', 0);
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    throw new ProprUpdateError(data?.error ?? `The rollback guard answered HTTP ${response.status}`, data?.code ?? 'GUARD_FAILED', response.status);
  }
}

export async function readGuardRollback(guard: FlyRollbackGuard): Promise<GuardRollbackStatus | null> {
  try {
    const response = await fetch(`${guard.url}/api/updates/fly/guard/rollback/status`, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'fly-force-instance-id': guard.machineId },
      body: JSON.stringify({ key: guard.key }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = await response.json() as { rollback?: GuardRollbackStatus | null };
    const phase = data.rollback?.phase;
    return phase === 'rolling_back' || phase === 'rolled_back' || phase === 'failed' ? data.rollback as GuardRollbackStatus : null;
  } catch {
    return null;
  }
}

/**
 * The version the instance runs, or null while it does not answer
 * (restarting). Read from `GET /api/admin/updates` rather than `/health`: a
 * Connect tunnel only routes `/api/*` and `/socket.io/*`, so `/health` is not
 * reachable through the hosted UI. A refusal is not acted on (no sign-in
 * redirect) while the Machine restarts; the next poll tries again.
 */
export async function readRunningVersion(): Promise<string | null> {
  return (await readRunningStatus())?.currentVersion ?? null;
}

/**
 * The version the instance runs and its last Fly update record, read as
 * {@link readRunningVersion} reads the version (null while it does not
 * answer): a wait for an update the guard rolled back by itself ends on
 * the record, since the version never becomes the target.
 */
export async function readRunningStatus(): Promise<{ currentVersion: string; lastUpdate: FlyUpdateRecord | null } | null> {
  try {
    const response = await apiFetch(`${API_BASE_URL}/api/admin/updates`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = await response.json() as { currentVersion?: unknown; fly?: { lastUpdate?: unknown } };
    if (typeof body.currentVersion !== 'string') return null;
    const last = body.fly?.lastUpdate;
    const lastUpdate = last && typeof last === 'object' && typeof (last as FlyUpdateRecord).phase === 'string' ? last as FlyUpdateRecord : null;
    return { currentVersion: body.currentVersion, lastUpdate };
  } catch {
    return null;
  }
}
