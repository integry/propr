import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { ordinaryIssueQueueEnabled, resolveOrdinaryIssueQueueSettings, type OrdinaryIssueQueueSettings } from '@propr/shared';
import type { RepoToMonitor } from '../config/configManager.js';
import type { IssueJobData } from './taskQueue.types.js';
import type { DispatchIdentity } from './issueDispatchLedger.js';

/** Read the same SQLite config as the caller, without initializing global DB or auth. */
export async function readOrdinaryQueueRepositories(database: Knex): Promise<RepoToMonitor[]> {
    const row = await database('system_configs').where({ key: 'repos_to_monitor' }).first('value');
    const value: unknown = row?.value == null ? [] : typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    if (!Array.isArray(value)) throw new Error('Invalid persisted repository configuration');
    return value as RepoToMonitor[];
}

export interface OrdinaryWaitingIssue {
    jobId: string;
    dispatchId: string;
    issue: string;
    kind: 'parent' | 'execution';
    data: IssueJobData;
    fifo: number;
    jobOrder: number;
}
export interface OrdinaryIssueQueueSnapshot {
    repository: string;
    /** Process cache scope; separate connections to the same SQLite file share it. */
    observationScope?: string;
    settings: OrdinaryIssueQueueSettings;
    candidates: OrdinaryWaitingIssue[];
}

const memoryScopes = new WeakMap<Knex, string>();
function observationScope(database: Knex): string {
    const connection = database.client.config.connection as { filename?: unknown } | undefined;
    if (typeof connection?.filename === 'string' && connection.filename !== ':memory:') {
        return createHash('sha256').update(path.resolve(connection.filename)).digest('hex');
    }
    let scope = memoryScopes.get(database);
    if (!scope) { scope = randomUUID(); memoryScopes.set(database, scope); }
    return scope;
}

/** Read immutable, projected label receipts only. All other sources and an issue
 * whose first execution has begun keep their existing dispatch/admission paths. */
function ordinaryWaiting(database: Knex, now: number) {
    return database('issue_dispatch_jobs as job')
        .join('issue_dispatch as slot', 'slot.dispatch_id', 'job.dispatch_id')
        .join('issue_dispatch_attempts as attempt', 'attempt.id', 'job.dispatch_id')
        .where('job.state', 'pending').whereNull('attempt.started_at').whereNull('job.handoff_from')
        .where(q => q.whereNull('job.run_key').orWhereRaw('job.run_key = job.id'))
        .where(q => q.whereNull('job.not_before').orWhere('job.not_before', '<=', now))
        .where(q => q.whereNull('job.hold_until').orWhere('job.hold_until', '<=', now))
        .whereRaw("json_extract(attempt.intent, '$.request.kind') = 'label'")
        .whereRaw("json_extract(attempt.intent, '$.occurrence.plan') is null and json_extract(attempt.intent, '$.occurrence.submission') is null")
        .whereRaw("json_extract(job.payload, '$.durableTriggerEventId') is not null")
        .whereRaw("json_extract(job.payload, '$.agentAdmissionParent') is null and json_extract(job.payload, '$.pluginCommand') is null")
        .whereRaw("json_extract(job.payload, '$.issuePublication') is null and json_extract(job.payload, '$.replacesTaskId') is null and json_extract(job.payload, '$.replacementBranch') is null")
        .whereRaw("json_extract(job.payload, '$.isRetryFromRateLimit') is not 1");
}

const columns = ['job.id as jobId', 'job.dispatch_id as dispatchId', 'slot.issue as issue', 'job.kind as kind', 'job.payload as payload', 'attempt.intent as intent'];
type WaitingRow = Omit<OrdinaryWaitingIssue, 'data'> & { payload: string; intent: string };

function decode(row: WaitingRow): OrdinaryWaitingIssue {
    return { jobId: row.jobId, dispatchId: row.dispatchId, issue: row.issue, kind: row.kind, fifo: row.fifo, jobOrder: row.jobOrder,
        data: JSON.parse(row.payload) as IssueJobData };
}

export interface OrdinaryQueueDelivery { identity: DispatchIdentity; jobId: string; kind: 'parent' | 'execution' }

export async function readOrdinaryIssueQueueSnapshot(database: Knex, { identity, jobId, kind }: OrdinaryQueueDelivery, now: number): Promise<OrdinaryIssueQueueSnapshot | null> {
    const current = await ordinaryWaiting(database, now).where({ 'slot.issue': identity.issue, 'slot.generation': identity.generation,
        'slot.dispatch_id': identity.dispatch_id, 'job.id': jobId, 'job.kind': kind }).first<WaitingRow>(...columns,
        database.raw('attempt.rowid as fifo'), database.raw('job.rowid as jobOrder'));
    if (!current) return null;
    const stored = JSON.parse(current.intent) as { occurrence: { repository: string; issueNumber: number } };
    const data = JSON.parse(current.payload) as IssueJobData;
    if (typeof stored.occurrence?.repository !== 'string' || stored.occurrence.repository.toLowerCase() !== `${data.repoOwner}/${data.repoName}`.toLowerCase()
        || stored.occurrence.issueNumber !== data.number) throw new Error('Ordinary issue receipt does not match its stored target');
    const repository = stored.occurrence.repository.toLowerCase();
    const repos = await readOrdinaryQueueRepositories(database);
    const settings = resolveOrdinaryIssueQueueSettings(repos, repository);
    // A disabled ordinary receipt still needs the transactional policy check.
    // Otherwise an off→on config change between this read and claimDelivery
    // could bypass newly enabled dependency admission. No GitHub reads or
    // cohort ranking are required while disabled.
    if (!ordinaryIssueQueueEnabled(settings)) return { repository, observationScope: observationScope(database), settings, candidates: [decode(current)] };
    // With dependencies only, no ranking scan is needed. The current issue is
    // still fenced by the same exact receipt when the decision is committed.
    const query = ordinaryWaiting(database, now).whereRaw("lower(json_extract(attempt.intent, '$.occurrence.repository')) = ?", [repository]);
    if (!settings.priorityLabels.length) void query.where('job.id', jobId);
    const rows = await query.select<WaitingRow[]>(...columns, database.raw('attempt.rowid as fifo'), database.raw('job.rowid as jobOrder'))
        .orderBy('fifo').orderBy('jobOrder');
    return { repository, observationScope: observationScope(database), settings, candidates: rows.map(decode) };
}

/** Compare the observed cohort beneath SQLite's writer lock. No GitHub IO or
 * queue calls happen while locked. A new ready receipt or competing claim
 * invalidates the ranking; a worker must re-observe before proceeding. */
export function sameOrdinaryIssueQueueSnapshot(expected: OrdinaryIssueQueueSnapshot | null, actual: OrdinaryIssueQueueSnapshot | null): boolean {
    if (!expected || !actual) return expected === actual;
    return expected.repository === actual.repository && JSON.stringify(expected.settings) === JSON.stringify(actual.settings)
        && JSON.stringify(expected.candidates.map(item => item.jobId)) === JSON.stringify(actual.candidates.map(item => item.jobId));
}
