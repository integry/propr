import { db, getDotWorkerSetupSnapshot, type ActiveDotOAuthRegistration, type DotWorkerSetupStatus } from '@propr/core';
import type { Knex } from 'knex';
import { readDotWorkerRuntimePolicy, sameMcpIdentity } from '@propr/core/mcp';
import { dotWorkerResource } from '../mcp/config.js';
import { readDotMcpSetup, type DotMcpSetup } from '../mcp/configResolver.js';
import { createDotWorkerOAuth, monitoredDotWorkerRepositories, validDotOAuthRegistrations } from '../mcp/dotOAuth.js';
import { readDotWorkerPollingEvidence, type DotPollRedis, type WorkerPollingStatus } from '../mcp/dotWorkerPolling.js';
import { McpStore } from '../mcp/store.js';
import { pendingDotWorkerEligibility, readDotPendingWork, type DotPendingWork } from './dotPendingWork.js';

type SetupStatus = 'verified' | 'not_configured' | 'unknown';
export interface DotSetupChecks {
  mcpHttps: SetupStatus;
  workerRegistration: SetupStatus;
  workerPolling: WorkerPollingStatus;
}

export interface DotWorkerSetup {
  endpointUrl?: string;
  oauthAuthorization: 'authorized' | 'not_authorized' | 'disabled' | 'unknown';
  oauthPolling?: 'recent' | 'not_seen' | 'unknown';
  /** Last successful eligible claim check among current OAuth workers; null when none is retained. */
  lastOAuthPollAt?: string | null;
}

interface DotOAuthSetupEvidence {
  setup?: DotWorkerSetup;
  eligibleWorkers: ActiveDotOAuthRegistration[];
  isAuthorized: boolean;
  monitoredRepositories?: ReadonlySet<string>;
}

export async function observeOAuthSetup(mcp: DotMcpSetup, database: Knex = db): Promise<DotOAuthSetupEvidence> {
  const absent = { isAuthorized: false, eligibleWorkers: [] };
  if (mcp.status === 'not_configured') return { ...absent, setup: { oauthAuthorization: 'disabled' } };
  if (mcp.status !== 'verified') return { ...absent, setup: { oauthAuthorization: 'unknown' } };
  if (!mcp.config) return absent;
  const config = mcp.config;
  const endpointUrl = dotWorkerResource(config.origin);
  try {
    const current = await readDotWorkerRuntimePolicy(database);
    if (!current) return { ...absent, setup: { endpointUrl, oauthAuthorization: 'disabled' } };
    if (!sameMcpIdentity(current, config)) {
      return { ...absent, setup: { oauthAuthorization: 'unknown' } };
    }
    const workers = await validDotOAuthRegistrations(createDotWorkerOAuth(new McpStore(database, current.encryptionKey), current));
    const isAuthorized = workers.length > 0;
    const monitoredRepositories = new Set(isAuthorized ? await monitoredDotWorkerRepositories(database) : []);
    return { isAuthorized, monitoredRepositories, eligibleWorkers: monitoredRepositories.size ? workers : [],
      setup: { endpointUrl, oauthAuthorization: isAuthorized ? 'authorized' : 'not_authorized' } };
  } catch {
    return { ...absent, setup: { endpointUrl, oauthAuthorization: 'unknown' } };
  }
}

type PollEvidence = Awaited<ReturnType<typeof readDotWorkerPollingEvidence>>;
function combinedPolling({
  mcp, workerRegistration, oauthEligible, available, evidence,
}: { mcp: SetupStatus; workerRegistration: SetupStatus; oauthEligible: boolean; available: boolean; evidence?: PollEvidence }): WorkerPollingStatus {
  if (mcp === 'unknown' || (workerRegistration === 'unknown' && !oauthEligible)) return 'unknown';
  if (!evidence) return 'not_verified';
  if (evidence.legacy === 'verified' || evidence.oauth === 'verified') return 'verified';
  return !available || evidence.legacy === 'unknown' || evidence.oauth === 'unknown' ? 'unknown' : 'not_verified';
}

function oauthPollingStatus(setup: DotWorkerSetup, evidence?: PollEvidence): NonNullable<DotWorkerSetup['oauthPolling']> {
  if (setup.oauthAuthorization === 'unknown' || evidence?.oauth === 'unknown') return 'unknown';
  return evidence?.oauth === 'verified' ? 'recent' : 'not_seen';
}

export interface DotSetupChecklist {
  dotSetupStatus: DotWorkerSetupStatus;
  dotSetupChecks: DotSetupChecks;
  dotWorkerSetup?: DotWorkerSetup;
  dotPendingWork?: DotPendingWork;
}

interface ChecklistOptions {
  includePending?: boolean;
  readMcp?: () => Promise<DotMcpSetup>;
  readRegistration?: typeof getDotWorkerSetupSnapshot;
  readOAuth?: typeof observeOAuthSetup;
}

function readPendingSnapshot(status: DotMcpSetup['status'],
  registration: Awaited<ReturnType<typeof getDotWorkerSetupSnapshot>>, oauth: DotOAuthSetupEvidence): Promise<DotPendingWork> {
  const state = oauth.setup?.oauthAuthorization;
  return readDotPendingWork(db, pendingDotWorkerEligibility({
    mcpStatus: status,
    legacy: registration.status === 'unavailable' ? undefined : new Set(registration.eligible.flatMap(worker => worker.repositories)),
    oauth: !state || state === 'unknown' ? undefined : oauth.monitoredRepositories ?? new Set(),
  }));
}

/** Expose only bounded state and the trusted configured public endpoint; no worker/repo identifiers or credentials. */
export async function readDotSetupChecklist(redis?: DotPollRedis, {
  includePending = false, readMcp = () => readDotMcpSetup(undefined, undefined, true),
  readRegistration = getDotWorkerSetupSnapshot, readOAuth = observeOAuthSetup,
}: ChecklistOptions = {}): Promise<DotSetupChecklist> {
  const [mcp, registration] = await Promise.all([readMcp(), readRegistration()]);
  const oauth = await readOAuth(mcp);
  const workerRegistration = registration.status === 'configured' ? 'verified' : registration.status === 'unavailable' ? 'unknown' : 'not_configured';
  const dotSetupStatus: DotWorkerSetupStatus = oauth.eligibleWorkers.length > 0 ? 'configured'
    : oauth.isAuthorized && registration.status !== 'configured' ? 'repository_not_configured' : registration.status;
  const evidence = mcp.status === 'verified' && dotSetupStatus === 'configured'
    ? await readDotWorkerPollingEvidence(redis, mcp.endpoint, registration.eligible, oauth.eligibleWorkers) : undefined;
  const workerPolling = combinedPolling({ mcp: mcp.status, workerRegistration, oauthEligible: oauth.eligibleWorkers.length > 0,
    available: !!redis, evidence });
  const dotPendingWork = includePending ? await readPendingSnapshot(mcp.status, registration, oauth) : undefined;
  return { dotSetupStatus, ...(dotPendingWork && { dotPendingWork }), dotSetupChecks: { mcpHttps: mcp.status, workerRegistration, workerPolling },
    ...(oauth.setup && { dotWorkerSetup: { ...oauth.setup, oauthPolling: oauthPollingStatus(oauth.setup, evidence),
      ...(evidence?.lastOAuthPollAt !== undefined && { lastOAuthPollAt: evidence.lastOAuthPollAt }) } }) };
}
