import { createHash } from 'node:crypto';
import type { ActiveDotOAuthRegistration, EligibleDotWorker } from '@propr/core';
import type { RedisClientType } from 'redis';
import type { McpConfig } from './config.js';

export const DOT_WORKER_POLL_TTL_SECONDS = 120;
export const DOT_OAUTH_POLL_HISTORY_SECONDS = 7 * 24 * 60 * 60;
const COMMAND_BUDGET_MS = 350;
export type WorkerPollingStatus = 'verified' | 'not_verified' | 'unknown';
type PollIdentity = EligibleDotWorker['worker'];
type Endpoint = Pick<McpConfig, 'instanceId' | 'resource'>;
export type DotPollRedis = Pick<RedisClientType, 'isReady' | 'sendCommand'>;

const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

// One expiring marker per bounded configured (worker, repository). The key is
// bound to the MCP deployment, registration generation and exact repo scope.
// No raw bearer, registration digest, identity, repository or task data is stored.
function pollKey(endpoint: Endpoint, worker: PollIdentity, repo: string): string {
  const instance = digest([endpoint.instanceId, endpoint.resource]);
  const registration = digest([worker.id, worker.tokenSha256, [...worker.repositories].sort(), repo]);
  return `propr:dot:poll:v1:{${instance}}:${registration}`;
}

function oauthInstance(endpoint: Endpoint) {
  const publicMcp = endpoint.resource.replace(/\/api\/mcp\/dot$/, '/api/mcp');
  return digest([endpoint.instanceId, publicMcp]);
}

function oauthPollKey(endpoint: Endpoint, grantId: string): string {
  return `propr:dot:poll:v1:{${oauthInstance(endpoint)}}:${digest(['oauth', grantId])}`;
}

function oauthLastClaimKey(endpoint: Endpoint, { id, generation }: ActiveDotOAuthRegistration): string {
  // Separate from legacy/heartbeat evidence and from grants that reacquired a slot.
  return `propr:dot:claim-time:v1:{${oauthInstance(endpoint)}}:${digest([id, generation])}`;
}

const RECORD_LATEST_CLAIM = `
  local prior = tonumber(redis.call('GET', KEYS[1]) or '')
  if prior and prior >= tonumber(ARGV[1]) then return 0 end
  redis.call('SET', KEYS[1], ARGV[1], 'PXAT', ARGV[2])
  return 1
`;

/** Capture server time at a successful, committed claim (including empty), never on heartbeats. */
export async function recordDotOAuthLastClaim(redis: DotPollRedis, endpoint: Endpoint, registration: ActiveDotOAuthRegistration): Promise<void> {
  if (!redis.isReady) return;
  const checkedAt = Date.now();
  try {
    await redis.sendCommand(['EVAL', RECORD_LATEST_CLAIM, '1', oauthLastClaimKey(endpoint, registration),
      String(checkedAt), String(checkedAt + DOT_OAUTH_POLL_HISTORY_SECONDS * 1000)],
    { abortSignal: AbortSignal.timeout(COMMAND_BUDGET_MS) });
  } catch { /* Best-effort; a telemetry failure never changes the claim outcome. */ }
}

/** Successful eligible claims (including empty) and live heartbeats, never registration alone. */
export async function recordDotOAuthWorkerPoll(redis: DotPollRedis, endpoint: Endpoint, grantId: string): Promise<void> {
  if (redis.isReady) await recordPoll(redis, oauthPollKey(endpoint, grantId));
}

async function recordPoll(redis: DotPollRedis, key: string): Promise<void> {
  try {
    const expiresAt = Date.now() + DOT_WORKER_POLL_TTL_SECONDS * 1000;
    await redis.sendCommand(['SET', key, '1', 'PXAT', String(expiresAt)],
      { abortSignal: AbortSignal.timeout(COMMAND_BUDGET_MS) });
  } catch { /* Evidence is best-effort; never break the worker's lease or alter its response. */ }
}

/** Call only after a successful authenticated and repository-authorized claim/heartbeat. */
export async function recordDotWorkerPoll(redis: DotPollRedis, endpoint: Endpoint, worker: PollIdentity, repo: string): Promise<void> {
  if (!redis.isReady || !worker.repositories.includes(repo)) return;
  await recordPoll(redis, pollKey(endpoint, worker, repo));
}

export async function readDotWorkerPolling(
  redis: DotPollRedis, endpoint: Endpoint, eligible: readonly EligibleDotWorker[], oauthGrantIds: readonly string[] = [],
): Promise<WorkerPollingStatus> {
  const evidence = await readDotWorkerPollingEvidence(redis, endpoint, eligible, oauthGrantIds);
  return evidence.legacy === 'verified' || evidence.oauth === 'verified' ? 'verified'
    : evidence.legacy === 'unknown' || evidence.oauth === 'unknown' ? 'unknown' : 'not_verified';
}

function markerStatus(records: Array<string | null> | null | undefined, { count, from }: { count: number; from: number }): WorkerPollingStatus {
  if (!count) return 'not_verified';
  const markers = records?.slice(from, from + count);
  if (!markers || markers.some(value => value !== null && value !== '1')) return 'unknown';
  return markers.includes('1') ? 'verified' : 'not_verified';
}

function latestOAuthClaim(records: Array<string | null> | undefined): string | null | undefined {
  if (!records?.length) return undefined;
  const now = Date.now();
  let latest = 0;
  for (const value of records) {
    if (value === null) continue;
    if (!/^\d{13}$/.test(value) || Number(value) > now) return undefined;
    const stamp = Number(value);
    if (now - stamp < DOT_OAUTH_POLL_HISTORY_SECONDS * 1000) latest = Math.max(latest, stamp);
  }
  return latest ? new Date(latest).toISOString() : null;
}

/** One bounded Redis read; heartbeat/legacy presence and claim-time history are independent. */
export async function readDotWorkerPollingEvidence(
  redis: DotPollRedis | undefined, endpoint: Endpoint, eligible: readonly EligibleDotWorker[],
  oauth: ReadonlyArray<ActiveDotOAuthRegistration | string>,
): Promise<{ legacy: WorkerPollingStatus; oauth: WorkerPollingStatus; lastOAuthPollAt?: string | null }> {
  const legacyKeys = eligible.flatMap(({ worker, repositories }) => repositories.map(repo => pollKey(endpoint, worker, repo)));
  const oauthKeys = oauth.map(grant => oauthPollKey(endpoint, typeof grant === 'string' ? grant : grant.id));
  const historyKeys = oauth.flatMap(grant => typeof grant === 'string' ? [] : [oauthLastClaimKey(endpoint, grant)]);
  const keys = [...legacyKeys, ...oauthKeys, ...historyKeys];
  const records = keys.length > 0 && redis?.isReady ? await readPollRecords(redis, keys) : null;
  const lastOAuthPollAt = latestOAuthClaim(records?.slice(legacyKeys.length + oauthKeys.length));
  return {
    legacy: markerStatus(records, { count: legacyKeys.length, from: 0 }),
    oauth: markerStatus(records, { count: oauthKeys.length, from: legacyKeys.length }),
    ...(lastOAuthPollAt !== undefined && { lastOAuthPollAt }),
  };
}

async function readPollRecords(redis: DotPollRedis, keys: string[]): Promise<Array<string | null> | null> {
  const signal = AbortSignal.timeout(COMMAND_BUDGET_MS);
  // Redis can stop an offline queued command, but an already sent command
  // may not abort. The read-only health request never waits beyond this budget.
  let finish!: (value: null) => void;
  const unavailable = new Promise<null>(resolve => { finish = resolve; });
  const onAbort = () => finish(null);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await Promise.race([unavailable, redis.sendCommand(['MGET', ...keys], { abortSignal: signal })]);
    if (!Array.isArray(response) || response.length !== keys.length || response.some(value => value !== null && typeof value !== 'string')) return null;
    return response;
  } catch { return null; }
  finally { signal.removeEventListener('abort', onAbort); }
}
