import { getDotWorkerSetupSnapshot, type DotWorkerSetupStatus } from '@propr/core';
import { readDotMcpSetup } from '../mcp/configResolver.js';
import { readDotWorkerPolling, type DotPollRedis, type WorkerPollingStatus } from '../mcp/dotWorkerPolling.js';

type SetupStatus = 'verified' | 'not_configured' | 'unknown';
export interface DotSetupChecks {
  mcpHttps: SetupStatus;
  workerRegistration: SetupStatus;
  workerPolling: WorkerPollingStatus;
}

/** Expose only bounded status values; no endpoint, worker, repository or credential identifiers. */
export async function readDotSetupChecklist(redis?: DotPollRedis, readMcp = readDotMcpSetup, readRegistration = getDotWorkerSetupSnapshot): Promise<{
  dotSetupStatus: DotWorkerSetupStatus; dotSetupChecks: DotSetupChecks;
}> {
  const [mcp, registration] = await Promise.all([readMcp(), readRegistration()]);
  const workerRegistration = registration.status === 'configured' ? 'verified' : registration.status === 'unavailable' ? 'unknown' : 'not_configured';
  const workerPolling = mcp.status === 'unknown' || workerRegistration === 'unknown' ? 'unknown'
    : mcp.status !== 'verified' || workerRegistration !== 'verified' ? 'not_verified'
    : redis ? await readDotWorkerPolling(redis, mcp.endpoint, registration.eligible) : 'unknown';
  return { dotSetupStatus: registration.status, dotSetupChecks: { mcpHttps: mcp.status, workerRegistration, workerPolling } };
}
