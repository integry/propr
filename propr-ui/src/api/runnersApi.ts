import type { ProprApi } from '@propr/client';
import type { PluginSettings } from '@propr/shared';
import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

/*
 * The runners read model (`GET /api/admin/runners/status`) and its actions.
 * Mirrors `packages/shared/src/runnerStatus.ts`; keep the two in step.
 */

export type RunnerConnectionState = 'connected' | 'disconnected' | 'pending' | 'revoked' | 'not_applicable';
export type RunnerHealth = 'ok' | 'disabled' | 'disconnected' | 'at_limit';
export type RunnerRateSource = 'operator' | 'provider' | 'rate_table' | 'none';
export type RunnerMachineState = 'provisioning' | 'starting' | 'ready' | 'destroying' | 'destroyed';
export type RunnerProviderMode = 'host' | 'ephemeral';

export interface RunnerRate {
  perHourUsd?: number;
  perCpuSecondUsd?: number;
  perGiBHourUsd?: number;
  monthlyUsd?: number;
  billedWhileIdle?: boolean;
}

export interface RunnerLimits {
  inferred: number | null;
  inferredSource: string | null;
  operator: number | null;
  effective: number | null;
}

export interface RunnerWaitReasons {
  globalLimit: number;
  agentCeiling: number;
  runnerLimit: number;
  recovering: number;
  starting: number;
}

export interface RunnerLoad {
  cpuCores: number | null;
  cpuTotal: number | null;
  memoryBytes: number | null;
  memoryTotalBytes: number | null;
  sampledAt: string;
}

export interface RunnerPackageStatus {
  status: 'disabled' | 'pending' | 'building' | 'ready' | 'failed';
  activePackages: string[];
  error?: string;
}

export interface RunnerMachine {
  provisioningId: string;
  machineId: string | null;
  runnerId: string | null;
  mode: RunnerProviderMode;
  state: RunnerMachineState;
  requestedAt: string;
  joinedAt: string | null;
  destroyedAt: string | null;
  ageSeconds: number;
  costUsd: number | null;
  lastError: string | null;
  /** A live machine started with provider settings the runner no longer has: it takes no new runs and is retired once its runs end. */
  outdated?: boolean;
}

export interface RunnerProviderInfo {
  plugin: string;
  provider: string;
  mode: RunnerProviderMode | null;
  maxMachines: number;
  minWarm: number;
  runsPerMachine: number;
  idleSeconds: number;
  joinTimeoutSeconds: number;
  settings: Record<string, string | number | boolean>;
}

export interface RunnerEnrolment {
  runnerId: string;
  name: string;
  state: string;
  publicKeyFingerprint: string | null;
  enrolmentTokenExpiresAt: string | null;
  enrolledAt: string | null;
  /** When this machine was revoked, not the last heartbeat or when a particular slot was acquired. */
  revokedAt?: string | null;
  labels: string[];
}

export interface RunnerStatus {
  id: string;
  kind: string;
  builtIn: boolean;
  enabled: boolean;
  name: string | null;
  os: string | null;
  arch: string | null;
  emulated: boolean | null;
  connection: RunnerConnectionState;
  lastSeenAt: string | null;
  capabilities: string[];
  limits: RunnerLimits;
  running: number;
  /** Oldest charged slot on a revoked runner definition; null if a legacy record has no admission time. */
  oldestHeldSince?: string | null;
  waiting: number;
  waitReasons: RunnerWaitReasons;
  rate: RunnerRate | null;
  rateSource: RunnerRateSource;
  hourlyUsd: number | null;
  packages: RunnerPackageStatus | null;
  load: RunnerLoad | null;
  enrolment: RunnerEnrolment | null;
  provider: RunnerProviderInfo | null;
  machines: RunnerMachine[];
  usedBy: string[];
  health: RunnerHealth;
  atLimitSince: string | null;
}

export interface RunnerProviderType {
  plugin: string;
  pluginName: string;
  provider: string;
  name: string;
  description?: string;
  mode: RunnerProviderMode;
  /** The manifest's settings schema for a runner of this type. */
  settings: PluginSettings;
  capabilities: { add: string[]; remove: string[] };
  priced: boolean;
}

export interface RunnersStatusResponse {
  asOf: string;
  runners: RunnerStatus[];
  providerTypes: RunnerProviderType[];
  atLimitAlertSeconds: number;
}

export interface RunnerJoinInstructions {
  token: string;
  expiresAt: string;
  instanceUrl: string;
  command: string;
  sshCommand: string;
}

export interface AddRemoteRunnerResponse {
  runner: RunnerStatus | null;
  join: RunnerJoinInstructions;
}

/**
 * What `POST /api/admin/runners/:id/enrolment-token` returns: a pending
 * runner's new one-time token and, when the instance URL is configured, the
 * join command with it. `runner` is the enrolment record, not a `RunnerStatus`.
 */
export interface RotateRunnerEnrolmentTokenResponse {
  runner: ProprApi.RemoteRunner;
  enrolment: { token: string; expiresAt: string };
  join?: RunnerJoinInstructions;
}

export interface RunnerConnectionTestResult {
  runner: string;
  ok: boolean;
  detail: string;
  testedAt: string;
}

/**
 * What `POST /api/admin/runners/:id/revoke` returns: the enrolment record of
 * the revoked runner (`RemoteRunnerRevocation`), not its `RunnerStatus` row.
 * It lacks limits, wait reasons, holders and machines, so callers re-read the
 * status rather than putting `runner` into the runners list.
 */
export interface RevokeRunnerResponse {
  runner: ProprApi.RemoteRunner;
  closedConnections: number;
  fencedHolders: number;
}

export interface AddRemoteRunnerInput {
  name: string;
  id?: string;
  labels?: string[];
  expiresInSeconds?: number;
  sshTarget?: string;
}

export interface AddProviderRunnerInput {
  id: string;
  plugin: string;
  provider: string;
  /** Manifest settings, keys without the `provider.` prefix. */
  settings: Record<string, string | number | boolean>;
  maxMachines: number;
  minWarm?: number;
  runsPerMachine?: number;
  idleSeconds?: number;
  joinTimeoutSeconds?: number;
  limit?: number;
}

/** The full settings of a provider runner: they replace its current ones (the run limit and rate stay). */
export interface ProviderRunnerSettingsInput {
  /** Manifest settings, keys without the `provider.` prefix; settings left out are cleared. */
  settings: Record<string, string | number | boolean>;
  maxMachines: number;
  minWarm?: number;
  runsPerMachine?: number;
  idleSeconds?: number;
  joinTimeoutSeconds?: number;
}

/** Socket.IO: client → server to join and leave the runner room, and the server's update event. */
export const RUNNER_SUBSCRIBE = 'subscribe:runners';
export const RUNNER_UNSUBSCRIBE = 'unsubscribe:runners';
export const RUNNER_UPDATE = 'runner:update';

export const RUNNER_UPDATE_CHANGES = [
  'connected', 'disconnected', 'revoked', 'enabled', 'disabled', 'limit_changed', 'rate_changed', 'settings_changed', 'created', 'removed',
  'machine_starting', 'machine_ready', 'machine_destroyed', 'machine_failed', 'counts', 'load',
] as const;
export type RunnerUpdateChange = typeof RUNNER_UPDATE_CHANGES[number];

export interface RunnerUpdatePayload {
  eventType: typeof RUNNER_UPDATE;
  runnerId: string;
  change: RunnerUpdateChange;
  occurredAt: string;
  running?: number;
  waiting?: number;
  load?: RunnerLoad;
  machine?: { provisioningId: string; machineId: string | null; state: RunnerMachineState };
}

export function isRunnerUpdatePayload(value: unknown): value is RunnerUpdatePayload {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.eventType === RUNNER_UPDATE
    && typeof record.runnerId === 'string' && record.runnerId.length > 0 && record.runnerId.length <= 64
    && typeof record.change === 'string' && (RUNNER_UPDATE_CHANGES as readonly string[]).includes(record.change)
    && typeof record.occurredAt === 'string';
}

/**
 * Apply a `runner:update` to the runners on screen. `counts` and `load` patch
 * the runner in place; any other change returns null: the caller re-reads the
 * status. An update for a runner not on screen also asks for a re-read.
 */
export function applyRunnerUpdate(runners: RunnerStatus[], update: RunnerUpdatePayload): RunnerStatus[] | null {
  // Counts belong to a definition. Load belongs to the enrolled machine,
  // which may back multiple definitions or share an id with an unrelated one.
  if (update.change === 'load') {
    const matches = (runner: RunnerStatus) => runner.enrolment?.runnerId === update.runnerId;
    if (!runners.some(matches)) return null;
    const load = update.load;
    return load ? runners.map(runner => matches(runner) ? { ...runner, load } : runner) : runners;
  }
  if (update.change !== 'counts' || !runners.some(runner => runner.id === update.runnerId)) return null;
  // A positive count alone cannot identify the oldest remaining hold. Fetch the count and age together.
  if (typeof update.running === 'number' && update.running > 0 && runners.some(runner => runner.id === update.runnerId && runner.connection === 'revoked' && runner.running !== update.running)) return null;
  return runners.map(runner => runner.id === update.runnerId ? {
    ...runner,
    ...(typeof update.running === 'number' ? { running: update.running } : {}),
    ...(typeof update.waiting === 'number' ? { waiting: update.waiting } : {}),
  } : runner);
}

const BASE = () => `${API_BASE_URL}/api/admin/runners`;
const runnerPath = (id: string, action: string) => `${BASE()}/${encodeURIComponent(id)}/${action}`;

async function send<T>(url: string, method: 'POST' | 'PUT', body?: unknown): Promise<T> {
  const response = await apiFetch(url, {
    method,
    credentials: 'include',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  await handleApiResponse(response);
  return response.json() as Promise<T>;
}

export async function getRunnersStatus(signal?: AbortSignal): Promise<RunnersStatusResponse> {
  const response = await apiFetch(`${BASE()}/status`, { credentials: 'include', cache: 'no-store', signal });
  await handleApiResponse(response);
  const data = await response.json() as RunnersStatusResponse;
  if (!data || !Array.isArray(data.runners)) throw new Error('Runner status unavailable');
  return { ...data, providerTypes: Array.isArray(data.providerTypes) ? data.providerTypes : [] };
}

export const addRemoteRunner = (input: AddRemoteRunnerInput) =>
  send<AddRemoteRunnerResponse>(`${BASE()}/remote`, 'POST', input);

export const addProviderRunner = (input: AddProviderRunnerInput) =>
  send<{ runner: RunnerStatus | null }>(`${BASE()}/provider`, 'POST', input);

/** Replace a provider runner's settings in place (same id); `changed` is false when they were already these. */
export const setProviderRunnerSettings = (id: string, input: ProviderRunnerSettingsInput) =>
  send<{ runner: RunnerStatus | null; changed: boolean }>(runnerPath(id, 'settings'), 'PUT', input);

export const setRunnerLimit = (id: string, limit: number | null) =>
  send<{ runner: RunnerStatus | null }>(runnerPath(id, 'limit'), 'PUT', { limit });

export const setRunnerRate = (id: string, rate: RunnerRate | null) =>
  send<{ runner: RunnerStatus | null }>(runnerPath(id, 'rate'), 'PUT', { rate });

export const setRunnerEnabled = (id: string, enabled: boolean) =>
  send<{ runner: RunnerStatus | null }>(runnerPath(id, enabled ? 'enable' : 'disable'), 'POST');

/** Replace a pending runner's enrolment token (by its enrolled runner id): the old one stops working. */
export const rotateRunnerEnrolmentToken = (enrolledRunnerId: string, input: { sshTarget?: string } = {}) =>
  send<RotateRunnerEnrolmentTokenResponse>(runnerPath(enrolledRunnerId, 'enrolment-token'), 'POST', input);

export const revokeRunner = (id: string) => send<RevokeRunnerResponse>(runnerPath(id, 'revoke'), 'POST');

export const testRunnerConnection = (id: string) => send<RunnerConnectionTestResult>(runnerPath(id, 'test'), 'POST');
