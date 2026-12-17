import { createHash } from 'node:crypto';
import type { EligibleDotWorker } from '@propr/core';
import type { RedisClientType } from 'redis';
import type { McpConfig } from './config.js';

export const DOT_WORKER_POLL_TTL_SECONDS = 120;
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

function oauthPollKey(endpoint: Endpoint, grantId: string): string {
  const publicMcp = endpoint.resource.replace(/\/api\/mcp\/dot$/, '/api/mcp');
  const instance = digest([endpoint.instanceId, publicMcp]);
  return `propr:dot:poll:v1:{${instance}}:${digest(['oauth', grantId])}`;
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

/** Read both kinds in one bounded Redis operation, keeping the evidence separate. */
export async function readDotWorkerPollingEvidence(
  redis: DotPollRedis | undefined, endpoint: Endpoint, eligible: readonly EligibleDotWorker[], oauthGrantIds: readonly string[],
): Promise<{ legacy: WorkerPollingStatus; oauth: WorkerPollingStatus }> {
  const legacyKeys = eligible.flatMap(({ worker, repositories }) => repositories.map(repo => pollKey(endpoint, worker, repo)));
  const oauthKeys = oauthGrantIds.map(id => oauthPollKey(endpoint, id));
  const keys = [...legacyKeys, ...oauthKeys];
  const records = keys.length > 0 && redis?.isReady ? await readPollRecords(redis, keys) : null;
  const status = (count: number, offset: number): WorkerPollingStatus => {
    if (!count) return 'not_verified';
    if (!records) return 'unknown';
    return records.slice(offset, offset + count).includes('1') ? 'verified' : 'not_verified';
  };
  return { legacy: status(legacyKeys.length, 0), oauth: status(oauthKeys.length, legacyKeys.length) };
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
    if (!Array.isArray(response) || response.length !== keys.length || response.some(value => value !== null && value !== '1')) return null;
    return response;
  } catch { return null; }
  finally { signal.removeEventListener('abort', onAbort); }
}
