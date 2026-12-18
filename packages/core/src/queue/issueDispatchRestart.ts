import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { readIssueDispatchMode } from './issueDispatchCutover.js';
import { issueDispatchProcessStatus, parseDispatchProcessIdentity } from './issueDispatchProcessProof.js';
import type { DispatchOwnership } from './issueDispatchLedger.js';

export const INTERRUPTED_ISSUE_TASK = 'Issue worker interrupted; its previous execution was reconciled. Existing work was retained.';
type RecoveryRow = {
    id: string; issue: string; generation: number; dispatch_id: string; claim_token: string; kind: 'parent' | 'execution';
    effects_owner: string | null; task_key: string | null; run_key: string | null; last_finished_claim: string | null; runtime_started_at: number | null;
    runtime_stopped_at: number | null; restart_attestation: string | null; reason: string | null;
    payload: string; runtime_payload: string | null; handoff_from: string | null;
};

const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex');
const outstandingJobs = (db: Knex) => db('issue_dispatch_jobs as job')
    .join('issue_dispatch as slot', 'job.dispatch_id', 'slot.dispatch_id')
    .where('job.state', 'running').whereNotNull('job.effects_started_at')
    .select<RecoveryRow[]>('job.id', 'slot.issue', 'slot.generation', 'job.dispatch_id', 'job.claim_token', 'job.kind',
        'job.effects_owner', 'job.task_key', 'job.run_key', 'job.last_finished_claim', 'job.runtime_started_at', 'job.runtime_stopped_at', 'job.restart_attestation', 'job.reason', 'job.payload', 'job.runtime_payload', 'job.handoff_from');

/** The exact current claim and the proof inspected by recovery; any new claim
 * or runtime checkpoint arriving afterwards invalidates our fenced write. */
const exact = (db: Knex, row: RecoveryRow) => db('issue_dispatch_jobs').where({
    id: row.id, dispatch_id: row.dispatch_id, state: 'running', claim_token: row.claim_token,
    effects_owner: row.effects_owner, runtime_started_at: row.runtime_started_at, runtime_stopped_at: row.runtime_stopped_at,
    restart_attestation: row.restart_attestation, task_key: row.task_key, last_finished_claim: row.last_finished_claim,
}).whereNotNull('effects_started_at').whereNull('provider_retry_error')
    .whereIn('dispatch_id', db('issue_dispatch').where({ issue: row.issue, generation: row.generation }).select('dispatch_id'));

async function workerStatus(row: RecoveryRow) {
    return issueDispatchProcessStatus(parseDispatchProcessIdentity(row.effects_owner));
}

type Resolution = 'resume' | 'retire_parent';
function attestedResolution(row: RecoveryRow): Resolution | null {
    if (!row.restart_attestation) return null;
    try {
        const value = JSON.parse(row.restart_attestation) as { resolution?: unknown; reference?: unknown; recordedAt?: unknown };
        if (typeof value?.reference === 'string' && value.reference.trim() && Number.isSafeInteger(value.recordedAt)
            && (value.resolution === 'resume' || value.resolution === 'retire_parent')) return value.resolution;
    } catch { /* Corrupt evidence must never unlock an exact claim. */ }
    return null;
}

export async function inspectHeldIssueDispatches(db: Knex) {
    return (await outstandingJobs(db)).map(row => ({
        jobId: row.id, dispatchId: row.dispatch_id, issue: row.issue, kind: row.kind,
        claim: fingerprint(row.claim_token), taskId: row.task_key, runKey: row.run_key, reason: row.reason,
        effectsOwner: parseDispatchProcessIdentity(row.effects_owner), runtimeStartedAt: row.runtime_started_at,
        runtimeStoppedAt: row.runtime_stopped_at, attestedResolution: attestedResolution(row),
    }));
}

/** Record positive external confirmation without mutating the job's state.
 * Call only under a deployment fence with the claim identified by status. */
export async function attestIssueDispatchRestart(
    db: Knex, input: { dispatchId: string; jobId: string; claim: string; reference: string; retireParent?: boolean },
): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(input.claim) || !input.reference.trim() || input.reference.length > 300) return false;
    const row = await outstandingJobs(db).where({ 'job.id': input.jobId, 'job.dispatch_id': input.dispatchId }).first();
    if (!row || input.claim !== fingerprint(row.claim_token) || (input.retireParent && row.kind !== 'parent')
        || await workerStatus(row) === 'alive') return false;
    const resolution: Resolution = input.retireParent ? 'retire_parent' : 'resume';
    return db.transaction(async trx => {
        // First statement owns the SQLite writer lock and checks protocol.
        const durable = await trx('issue_dispatch_mode').where({ id: 1, mode: 'durable' }).update({ mode: 'durable' });
        if (durable !== 1) return false;
        const reference = input.reference.trim();
        const recordedAt = Date.now();
        const updated = await exact(trx, row).whereNull('restart_attestation').update({
            restart_attestation: JSON.stringify({ reference, recordedAt, resolution }),
        });
        if (!updated) return false;
        await trx('issue_dispatch_restart_receipts').insert({
            job_id: row.id, dispatch_id: row.dispatch_id, claim_fingerprint: input.claim, reference, recorded_at: recordedAt, resolution,
        });
        return true;
    });
}

export type RecoveredIssueTaskEvidence = { state: 'completed' | 'failed' | 'cancelled'; timestamp?: string; metadata?: Record<string, unknown> };
type PrepareTask = (taskId: string, dispatchId: string) => Promise<RecoveredIssueTaskEvidence | 'conflict' | null>;
type RecoveryProof = {
    workerStatus?: typeof workerStatus;
    prepareTask: PrepareTask;
};
type Recovered = 'requeued' | 'settled' | 'held' | 'live' | 'stale';

function matchesTask(row: RecoveryRow, jobId: string | null, payload: string | null): boolean {
    if (jobId !== row.id || !payload) return false;
    try { return (JSON.parse(payload) as { durableDispatchId?: string } | null)?.durableDispatchId === row.dispatch_id; }
    catch { return false; }
}

const isTerminal = (state: unknown): state is RecoveredIssueTaskEvidence['state'] => ['completed', 'failed', 'cancelled'].includes(String(state));

type TerminalDispatchResult = { state: 'completed' | 'failed'; reason: string };
const interruptedResult: TerminalDispatchResult = { state: 'failed', reason: 'worker_interrupted_and_reconciled' };
type TaskPrResult = { status?: unknown; prCreated?: unknown; prNumber?: unknown; prUrl?: unknown; claudeSuccess?: unknown; terminalReason?: unknown };

function readTaskResult(value: unknown): { pr: TaskPrResult; terminalReason?: unknown } {
    try {
        const metadata = (typeof value === 'string' ? JSON.parse(value) : value) as { prResult?: unknown; terminalReason?: unknown } | null;
        const pr = metadata?.prResult;
        return { pr: pr && typeof pr === 'object' ? pr : {}, terminalReason: metadata?.terminalReason };
    } catch { return { pr: {} }; }
}

const exitedWithdrawal = (row: RecoveryRow) => row.kind === 'execution' && row.task_key && row.reason === 'withdrawal_interrupted'
    && row.claim_token === row.last_finished_claim && row.runtime_started_at === null && row.runtime_stopped_at === null;

function exactPublishedPullRequest(pr: TaskPrResult, repository: string): number | null {
    if (pr.prCreated !== true || typeof pr.prNumber !== 'number' || !Number.isSafeInteger(pr.prNumber)
        || pr.prNumber < 1 || typeof pr.prUrl !== 'string' || typeof repository !== 'string') return null;
    const match = /^https:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(pr.prUrl)
        ?? /^https:\/\/api\.github\.com\/repos\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pulls\/([1-9]\d*)\/?$/i.exec(pr.prUrl);
    return match && match[1].toLowerCase() === repository.toLowerCase() && Number(match[2]) === pr.prNumber ? pr.prNumber : null;
}

function recoveredTaskResult(state: RecoveredIssueTaskEvidence['state'], metadata: unknown, repository: string): TerminalDispatchResult {
    const { pr, terminalReason } = readTaskResult(metadata);
    if (state === 'cancelled') return terminalReason === 'cancelled_issue_closed'
        ? { state: 'failed', reason: terminalReason } : interruptedResult;
    const number = exactPublishedPullRequest(pr, repository);
    if (number) {
        if (state === 'completed' && (pr.status === 'complete_with_pr' || pr.status === 'partial_with_pr')) {
            return { state: 'completed', reason: `${pr.status}:${number}` };
        }
        // The normal durable JobResult retains a published PR even if the
        // agent itself failed. Task history records it as agent failure.
        if (state === 'failed' && pr.status === 'claude_processing_failed') return { state: 'completed', reason: `partial_with_pr:${number}` };
    }
    if (pr.prCreated === false) {
        if (pr.status === 'blocked' && pr.terminalReason === 'blocked' && state === 'completed') return { state: 'failed', reason: 'blocked' };
        if (pr.status === 'claude_processing_failed' && state === 'failed') return { state: 'failed', reason: 'claude_processing_failed' };
        if (pr.status === 'claude_success_no_changes' && pr.claudeSuccess === true && state === 'completed') {
            // Terminal task history has no authenticated no-change merge
            // disposition. Do not synthesize the plan's merge receipt here.
            return { state: 'completed', reason: 'claude_success_no_changes' };
        }
    }
    return state === 'completed' ? { state, reason: 'reconciled_completed_task' } : interruptedResult;
}

async function settleInterruptedTask(db: Knex, row: RecoveryRow, taskEvidence: RecoveredIssueTaskEvidence | null): Promise<Recovered> {
    return db.transaction(async trx => {
        // Serialize with the runtime boundary and concurrent recovery. This
        // does not change the claim token or release ownership on error.
        if (!await exact(trx, row).update({ claim_token: row.claim_token })) return 'stale';
        let outcome = interruptedResult;
        if (row.task_key) {
            const task = await trx('tasks').where({ task_id: row.task_key }).first('job_id', 'initial_job_data', 'repository');
            if (task && !matchesTask(row, task.job_id, task.initial_job_data)) return 'held';
            if (task) {
                const latest = await trx('task_history').where({ task_id: row.task_key }).orderBy('history_id', 'desc').first('state', 'metadata');
                if (isTerminal(latest?.state)) outcome = recoveredTaskResult(latest.state, latest.metadata, task.repository);
                else {
                    // SQL is the durable task view. Preserve terminal Redis
                    // evidence during repair, including any existing PR data.
                    const state = taskEvidence?.state ?? 'failed';
                    await trx('task_history').insert({
                        task_id: row.task_key, state, reason: INTERRUPTED_ISSUE_TASK,
                        timestamp: taskEvidence?.timestamp ?? new Date().toISOString(),
                        metadata: JSON.stringify({ ...taskEvidence?.metadata, dispatchRecovery: true }),
                    });
                    outcome = recoveredTaskResult(state, taskEvidence?.metadata, task.repository);
                }
            } else if (taskEvidence) {
                // A missing task durable row with a live exact Redis
                // occurrence requires investigation, not loss of its result.
                return 'held';
            }
        }
        // Preserve the guard's no-launch proof for a later explicit relabel
        // without downgrading an already recorded issue closure to a retry.
        if (outcome.reason === 'cancelled_issue_closed' && exitedWithdrawal(row)) outcome = { state: 'failed', reason: 'preflight: cancelled_issue_closed' };
        if (outcome === interruptedResult && row.reason === 'withdrawal_interrupted') outcome = { state: 'failed', reason: row.reason };
        await exact(trx, row).update({ ...outcome, claim_token: null });
        return 'settled';
    });
}

async function recoverChild(db: Knex, row: RecoveryRow, prepareTask: PrepareTask): Promise<Recovered> {
    const task = row.task_key && await db('tasks').where({ task_id: row.task_key }).first('job_id', 'initial_job_data');
    if (task && !matchesTask(row, task.job_id, task.initial_job_data)) return 'held';
    const latest = task && await db('task_history').where({ task_id: row.task_key }).orderBy('history_id', 'desc').first('state');
    // Never write a second terminal state based on stale Redis if SQLite
    // already recorded the canonical task result.
    const taskEvidence = row.task_key && !isTerminal(latest?.state) ? await prepareTask(row.task_key, row.dispatch_id) : null;
    return taskEvidence === 'conflict' ? 'held' : settleInterruptedTask(db, row, taskEvidence);
}

async function recoverParent(db: Knex, row: RecoveryRow, resolution: Resolution | null): Promise<Recovered> {
    // An operator may elect to retire an accepted parent whose ambiguous
    // comment cannot be read back. This never resends, creates children,
    // consumes a newer request, clears task data or edits GitHub.
    if (resolution === 'retire_parent') return await exact(db, row).update({
        state: 'failed', claim_token: null, reason: 'operator_retired_interrupted_parent',
    }) ? 'settled' : 'stale';
    return await exact(db, row).update({
        state: 'pending', claim_token: null, effects_started_at: null, effects_owner: null,
        reason: null, restart_attestation: null,
    }) ? 'requeued' : 'stale';
}

/** Unlike an interrupted agent, a stopped worker's published-branch
 * checkpoint can be compared against GitHub without doing any agent work.
 * Re-arm only if it still binds the exact task in this generation. */
async function recoverPendingPublication(db: Knex, row: RecoveryRow): Promise<Recovered | null> {
    let payload: import('./taskQueue.types.js').IssueJobData;
    try {
        payload = JSON.parse(row.runtime_payload ?? row.payload);
    } catch { return null; }
    const saved = payload?.issuePublication;
    if (!saved?.taskId || saved.repository !== `${payload.repoOwner}/${payload.repoName}`
        || saved.issueNumber !== payload.number || !/^[a-f0-9]{40,64}$/.test(saved.commit?.commitHash)
        || (row.task_key && row.task_key !== saved.taskId)) return null;
    return db.transaction(async trx => {
        const claim = () => exact(trx, row).where({ payload: row.payload, runtime_payload: row.runtime_payload });
        if (!await claim().update({ claim_token: row.claim_token })) return 'stale';
        const task = await trx('tasks').where({ task_id: saved.taskId }).first('job_id', 'initial_job_data', 'repository');
        if (!task || task.repository?.toLowerCase() !== saved.repository.toLowerCase()) return 'held';
        if (!matchesTask(row, task.job_id, task.initial_job_data)) {
            // A successor may have entered its guard but not yet bound the
            // existing task's job ID. Only its exact fenced predecessor counts.
            if (!row.handoff_from || task.job_id !== row.handoff_from || !matchesTask({ ...row, id: row.handoff_from }, task.job_id, task.initial_job_data)) return 'held';
            const prior = await trx('issue_dispatch_jobs').where({
                id: row.handoff_from, dispatch_id: row.dispatch_id, task_key: saved.taskId,
            }).first('id');
            if (!prior) return 'held';
        }
        const history = await trx('task_history').where({ task_id: saved.taskId }).orderBy('history_id', 'desc').first('state', 'metadata');
        if (!history) return 'held';
        if (isTerminal(history.state)) {
            const outcome = recoveredTaskResult(history.state, history.metadata, task.repository);
            return await claim().update({ ...outcome, claim_token: null }) ? 'settled' : 'stale';
        }
        return await claim().update({
            state: 'pending', claim_token: null, effects_started_at: null, effects_owner: null,
            reason: null, restart_attestation: null,
        }) ? 'requeued' : 'stale';
    });
}

/** Parent effects are replayable only after fencing the prior worker: label
 * projections express the same state and ambiguous follow-up POSTs consult
 * the persisted commentStarted checkpoint and read back instead of resending.
 * Interrupted children are never relaunched; positive exit evidence lets us
 * finalize their exact task and retain any result/PR/worktree.
 */
export async function recoverInterruptedIssueDispatch(
    db: Knex, owner: DispatchOwnership, dependencies: RecoveryProof,
): Promise<Recovered> {
    const row = await outstandingJobs(db).where({
        'job.id': owner.jobId, 'job.dispatch_id': owner.identity.dispatch_id, 'job.claim_token': owner.token,
        'slot.issue': owner.identity.issue, 'slot.generation': owner.identity.generation,
    }).first();
    if (!row || await readIssueDispatchMode(db) !== 'durable') return 'stale';
    // A guard that returned a positive exit receipt has relinquished every
    // worker write on this claim. Reconcile only the task it may have created,
    // even if the worker has since taken another job or changed namespaces.
    if (exitedWithdrawal(row)) return recoverChild(db, row, dependencies.prepareTask);
    const process = await (dependencies.workerStatus ?? workerStatus)(row);
    const resolution = attestedResolution(row);
    if (process === 'alive') return 'live';
    if (process !== 'stopped' && !resolution) return 'held';
    const noLaunch = Boolean(parseDispatchProcessIdentity(row.effects_owner)) && row.runtime_started_at === null;
    if (row.kind === 'execution' && !noLaunch && row.runtime_stopped_at === null && !resolution) return 'held';
    if (row.kind === 'parent') return recoverParent(db, row, resolution);
    return await recoverPendingPublication(db, row) ?? recoverChild(db, row, dependencies.prepareTask);
}
