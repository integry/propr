import { db, getConfigWithClient, getDotWorkerSetupSnapshot, type DotWorkerSetupStatus, type RepoToMonitor } from '@propr/core';
import type { Knex } from 'knex';
import { readDotWorkerRuntimePolicy } from '@propr/core/mcp';
import { dotWorkerResource } from '../mcp/config.js';
import { readDotMcpSetup, type DotMcpSetup } from '../mcp/configResolver.js';
import { createDotWorkerOAuth, validDotOAuthGrantIds } from '../mcp/dotOAuth.js';
import { readDotWorkerPolling, type DotPollRedis, type WorkerPollingStatus } from '../mcp/dotWorkerPolling.js';
import { McpStore } from '../mcp/store.js';

type SetupStatus = 'verified' | 'not_configured' | 'unknown';
export interface DotSetupChecks {
  mcpHttps: SetupStatus;
  workerRegistration: SetupStatus;
  workerPolling: WorkerPollingStatus;
}

export interface DotWorkerSetup {
  endpointUrl?: string;
  oauthAuthorization: 'authorized' | 'not_authorized' | 'disabled' | 'unknown';
}

interface DotOAuthSetupEvidence {
  setup?: DotWorkerSetup;
  eligibleGrantIds: string[];
  isAuthorized: boolean;
}

export async function observeOAuthSetup(mcp: DotMcpSetup, database: Knex = db): Promise<DotOAuthSetupEvidence> {
  const absent = { isAuthorized: false, eligibleGrantIds: [] };
  if (mcp.status === 'not_configured') return { ...absent, setup: { oauthAuthorization: 'disabled' } };
  if (mcp.status !== 'verified') return { ...absent, setup: { oauthAuthorization: 'unknown' } };
  if (!mcp.config) return absent;
  const config = mcp.config;
  const endpointUrl = dotWorkerResource(config.origin);
  try {
    const current = await readDotWorkerRuntimePolicy(database);
    if (!current) return { ...absent, setup: { endpointUrl, oauthAuthorization: 'disabled' } };
    if (current.origin !== config.origin || current.instanceId !== config.instanceId) {
      return { ...absent, setup: { oauthAuthorization: 'unknown' } };
    }
    const ids = await validDotOAuthGrantIds(createDotWorkerOAuth(new McpStore(database, current.encryptionKey), current));
    const isAuthorized = ids.length > 0;
    const repos = isAuthorized ? await getConfigWithClient<RepoToMonitor[]>('repos_to_monitor', [], database, true) : [];
    const monitored = Array.isArray(repos) && repos.some(repo => repo?.enabled === true && typeof repo.name === 'string');
    return { isAuthorized, eligibleGrantIds: monitored ? ids : [],
      setup: { endpointUrl, oauthAuthorization: isAuthorized ? 'authorized' : 'not_authorized' } };
  } catch {
    return { ...absent, setup: { endpointUrl, oauthAuthorization: 'unknown' } };
  }
}

/** Expose only bounded state and the trusted configured public endpoint; no worker/repo identifiers or credentials. */
export async function readDotSetupChecklist(
  redis?: DotPollRedis, readMcp = () => readDotMcpSetup(undefined, undefined, true),
  readRegistration = getDotWorkerSetupSnapshot, readOAuth = observeOAuthSetup,
): Promise<{ dotSetupStatus: DotWorkerSetupStatus; dotSetupChecks: DotSetupChecks; dotWorkerSetup?: DotWorkerSetup }> {
  const [mcp, registration] = await Promise.all([readMcp(), readRegistration()]);
  const oauth = await readOAuth(mcp);
  const workerRegistration = registration.status === 'configured' ? 'verified' : registration.status === 'unavailable' ? 'unknown' : 'not_configured';
  const dotSetupStatus: DotWorkerSetupStatus = oauth.eligibleGrantIds.length > 0 ? 'configured'
    : oauth.isAuthorized && registration.status !== 'configured' ? 'repository_not_configured' : registration.status;
  const workerPolling = mcp.status === 'unknown' || (workerRegistration === 'unknown' && !oauth.eligibleGrantIds.length) ? 'unknown'
    : mcp.status !== 'verified' || dotSetupStatus !== 'configured' ? 'not_verified'
    : redis ? await readDotWorkerPolling(redis, mcp.endpoint, registration.eligible, oauth.eligibleGrantIds) : 'unknown';
  return { dotSetupStatus, dotSetupChecks: { mcpHttps: mcp.status, workerRegistration, workerPolling },
    ...(oauth.setup && { dotWorkerSetup: oauth.setup }) };
}
