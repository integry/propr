import { createHash, randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import {
    DOT_AGENT_PLAN_MAX_BYTES, DOT_AGENT_PLAN_MAX_FILES, DOT_AGENT_PROMPT_MAX_BYTES, DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES, type DotPlanOutputPayload,
    normalizeDotSubagentDefaults, DOT_REVIEW_CLAIM_WINDOW_MS, type DotSubagentDefaults,
    readDotReviewExecution, type DotReviewExecution,
    DOT_AGENT_MERGE_MAX_BYTES, DOT_AGENT_MERGE_MAX_FILES, DOT_AGENT_MERGE_MAX_FILE_BYTES, type DotMergeOutputPayload,
} from '@propr/shared';
import { admitDotReview, type DotReviewAdmissionOwner } from './dotReviewAdmission.js';
import type { DotMergeSnapshot } from './dotMergeSnapshot.js';
import type { DotPlanSnapshot } from '../../services/taskPlanning/dotPlanWorkspace.js';

const TABLE = 'dot_agent_work';
const LEASE_MS = 5 * 60_000;
export const DOT_MAX_RESULT_TIMEOUT_MS = 60 * 60_000;
const MAX_PROGRESS = 64;
const PAYLOAD_RETENTION_MS = 24 * 60 * 60_000;
const PURGE_LIMIT = 100;
const encoder = (value: string) => Buffer.byteLength(JSON.stringify(value));

export const DOT_AGENT_PROGRESS_STAGES = ['inspecting', 'editing', 'testing', 'preview', 'reporting'] as const;

export interface DotAgentWork {
    id: string;
    repository: string;
    kind: 'execute' | 'analyze' | 'plan' | 'merge';
    mergeSnapshot?: DotMergeSnapshot;
    planWorkspace?: DotPlanSnapshot;
    baseSha?: string;
    taskId?: string;
    issueNumber?: number;
    prNumber?: number;
    responseFormat?: 'text' | 'json';
    /** Server-authored refinement whose private JSON can travel outside the summary. */
    planRefinement?: true;
    prompt: string;
    model: string;
    dotSubagentDefaults?: DotSubagentDefaults;
    expiresAt: number;
}

/** Only ProPR's pinned PR review adapter submits a relative result budget. */
export type DotAgentWorkSubmission =
    | (DotAgentWork & { reviewResultTimeoutMs?: undefined; reviewOwner?: undefined })
    | (Omit<DotAgentWork, 'expiresAt'> & { reviewResultTimeoutMs: number; reviewOwner?: DotReviewAdmissionOwner; expiresAt?: undefined });

type DotClaimLanes = { includePlanning?: boolean; includeMergeConflicts?: boolean; reviewsOnly?: boolean };

export interface DotAgentClaim extends DotAgentWork {
    /** Server-classified exact-head PR review, not inferred from a PR reference. */
    prReview?: true;
    lease: string;
    leaseExpiresAt: number;
}

export interface DotAgentProgress {
    stage: typeof DOT_AGENT_PROGRESS_STAGES[number];
    message: string;
}

export interface DotAgentResult {
    status: 'succeeded' | 'failed';
    summary: string;
    patch?: string;
    planResult?: DotPlanOutputPayload;
    planRefinementResult?: string;
    mergeResult?: DotMergeOutputPayload;
    reviewExecution?: DotReviewExecution;
}

// 'awaiting' is invisible to old claimers during rolling upgrades.
type State = 'pending' | 'awaiting' | 'leased' | 'completed' | 'cancelled';
interface WorkRow {
    id: string;
    repository: string;
    kind: DotAgentWork['kind'];
    base_sha: string | null;
    plan_workspace_json: string | null;
    merge_snapshot_json: string | null;
    subagent_defaults_json: string | null;
    task_id: string | null;
    issue_number: number | null;
    pr_number: number | null;
    response_format: DotAgentWork['responseFormat'] | null;
    plan_refinement?: number | null;
    work_digest: string;
    prompt: string;
    model: string;
    work_expires_at: number;
    review_result_timeout_ms: number | null;
    enqueued_at: number;
    state: State;
    lease_holder: string | null;
    lease_hash: string | null;
    lease_expires_at: number | null;
    attempts: number;
    progress_json: string;
    result_json: string | null;
    result_status: DotAgentResult['status'] | null;
    settled_at: number | null;
    payload_purged_at: number | null;
}

type ProgressEntry = DotAgentProgress & { at: number };
export interface DotAgentWorkState extends DotAgentWork {
    state: Exclude<State, 'awaiting'> | 'expired';
    attempts: number;
    progress: ProgressEntry[];
    result: DotAgentResult | null;
    resultStatus: DotAgentResult['status'] | null;
    payloadPurged: boolean;
}

function repositoryKey(value: string): string {
    if (typeof value !== 'string' || value.length > 255 || !/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/i.test(value)) {
        throw new TypeError('Invalid Dot work repository');
    }
    return value.toLowerCase();
}

function checkText(value: string, field: string, maximumBytes: number): void {
    if (typeof value !== 'string' || value.trim() === '' || encoder(value) > maximumBytes) {
        throw new TypeError(`Invalid Dot work ${field}`);
    }
}

function checkId(id: string): void {
    if (typeof id !== 'string' || !/^[a-z0-9_.:-]{1,255}$/i.test(id)) throw new TypeError('Invalid Dot work id');
}

function checkHolder(holder: string): void {
    checkText(holder, 'holder', 260);
}

function checkWork(work: DotAgentWorkSubmission): string {
    const repository = repositoryKey(work.repository);
    checkId(work.id);
    checkText(work.model, 'model', 260);
    checkText(work.prompt, 'prompt', DOT_AGENT_PROMPT_MAX_BYTES);
    if (work.taskId !== undefined) checkText(work.taskId, 'task reference', 260);
    for (const number of [work.issueNumber, work.prNumber]) {
        if (number !== undefined && (!Number.isSafeInteger(number) || number < 1)) throw new TypeError('Invalid Dot work reference');
    }
    if (!['execute', 'analyze', 'plan', 'merge'].includes(work.kind) ||
        (work.responseFormat !== undefined && work.responseFormat !== 'text' && work.responseFormat !== 'json') ||
        (work.baseSha !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(work.baseSha))) {
        throw new TypeError('Invalid Dot work request');
    }
    if (work.planRefinement !== undefined && (work.planRefinement !== true || work.kind !== 'analyze' ||
        !work.taskId || work.issueNumber || work.prNumber || work.baseSha || work.reviewResultTimeoutMs !== undefined)) {
        throw new TypeError('Invalid Dot plan refinement assignment');
    }
    checkWorkTiming(work);
    checkPlanWork(work);
    checkMergeWork(work);
    return repository;
}

function checkWorkTiming(work: DotAgentWorkSubmission): void {
    if (work.reviewResultTimeoutMs === undefined) {
        if (work.reviewOwner !== undefined || !Number.isSafeInteger(work.expiresAt) || work.expiresAt < 1) throw new TypeError('Invalid Dot work request');
    } else if (work.expiresAt !== undefined || work.kind !== 'analyze' || !work.prNumber || !work.baseSha || work.responseFormat !== 'text'
        || !Number.isSafeInteger(work.reviewResultTimeoutMs) || work.reviewResultTimeoutMs < 1_000 || work.reviewResultTimeoutMs > DOT_MAX_RESULT_TIMEOUT_MS
        || (work.reviewOwner !== undefined && (!/^[a-f0-9]{64}$/.test(work.reviewOwner.key) || typeof work.reviewOwner.assertCurrent !== 'function'))) {
        throw new TypeError('Invalid scheduled Dot PR review');
    }
}

function refinementColumns(planRefinement?: true): { plan_refinement?: 1 } {
    return planRefinement ? { plan_refinement: 1 } : {};
}

function identityTiming(work: DotAgentWorkSubmission) {
    if (work.reviewResultTimeoutMs === undefined) return { work_expires_at: work.expiresAt };
    return { review_result_timeout_ms: work.reviewResultTimeoutMs, ...(work.reviewOwner && { review_request_key: work.reviewOwner.key }) };
}

function admissionTiming(work: DotAgentWorkSubmission, now: number) {
    return work.reviewResultTimeoutMs === undefined ? { work_expires_at: work.expiresAt } : {
        review_result_timeout_ms: work.reviewResultTimeoutMs, state: 'awaiting' as const, work_expires_at: now + DOT_REVIEW_CLAIM_WINDOW_MS,
    };
}

function checkPlanWork(work: Omit<DotAgentWork, 'expiresAt'>): void {
    if (((work.kind === 'plan') !== (work.planWorkspace !== undefined)) ||
        (work.kind === 'plan' && [work.baseSha, work.issueNumber, work.prNumber, work.responseFormat].some(value => value !== undefined)) ||
        (work.planWorkspace && !validPlanEnvelope(work.planWorkspace, 3))) {
        throw new TypeError('Invalid Dot plan assignment');
    }
}

function checkMergeWork(work: Omit<DotAgentWork, 'expiresAt'>): void {
    if (((work.kind === 'merge') !== (work.mergeSnapshot !== undefined)) ||
        (work.mergeSnapshot && (!work.prNumber || work.baseSha || work.responseFormat || work.issueNumber ||
            !/^[0-9a-f]{64}$/.test(work.mergeSnapshot.snapshotId) || !Array.isArray(work.mergeSnapshot.files) ||
            work.mergeSnapshot.files.length === 0 || work.mergeSnapshot.files.length > DOT_AGENT_MERGE_MAX_FILES ||
            Buffer.byteLength(JSON.stringify(JSON.stringify(work.mergeSnapshot))) > DOT_AGENT_MERGE_MAX_BYTES))) {
        throw new TypeError('Invalid Dot merge assignment');
    }
}

function validPlanEnvelope(value: DotPlanOutputPayload, maxFiles: number): boolean {
    return !!value && typeof value === 'object' && typeof value.inputDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(value.inputDigest) && Array.isArray(value.files) && value.files.length <= maxFiles &&
        value.files.every(file => file != null && typeof file.path === 'string' && typeof file.text === 'string' && file.path.length <= 64 && file.text.length <= DOT_AGENT_PLAN_MAX_BYTES) &&
        Buffer.byteLength(JSON.stringify(value)) <= DOT_AGENT_PLAN_MAX_BYTES;
}

function validMergeEnvelope(value: DotMergeOutputPayload): boolean {
    return !!value && typeof value === 'object' && typeof value.snapshotId === 'string' &&
        /^[a-f0-9]{64}$/.test(value.snapshotId) && Array.isArray(value.files) &&
        value.files.length > 0 && value.files.length <= DOT_AGENT_MERGE_MAX_FILES &&
        value.files.every(file => file != null && typeof file.path === 'string' && typeof file.text === 'string' &&
            file.path.length > 0 && file.path.length <= 255 && Buffer.byteLength(file.text) <= DOT_AGENT_MERGE_MAX_FILE_BYTES) &&
        Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= DOT_AGENT_MERGE_MAX_BYTES;
}

function checkReviewExecution(result: DotAgentResult): DotReviewExecution | undefined {
    if (result.reviewExecution === undefined) return;
    const reviewExecution = readDotReviewExecution(result.reviewExecution);
    if (!reviewExecution || result.status !== 'succeeded' || result.patch !== undefined ||
        result.planResult !== undefined || result.mergeResult !== undefined) {
        throw new TypeError('Invalid Dot review execution metadata');
    }
    return reviewExecution;
}

function checkPlanRefinementResult(result: DotAgentResult): string | undefined {
    if (result.planRefinementResult === undefined) return;
    if (result.status !== 'succeeded' || result.patch !== undefined || result.planResult !== undefined ||
        result.mergeResult !== undefined || result.reviewExecution !== undefined) {
        throw new TypeError('Invalid Dot plan refinement result envelope');
    }
    checkText(result.planRefinementResult, 'plan refinement result', DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES);
    return result.planRefinementResult;
}

function checkResult(result: DotAgentResult): DotAgentResult {
    if (result.status !== 'succeeded' && result.status !== 'failed') throw new TypeError('Invalid Dot work outcome');
    checkText(result.summary, 'summary', 16 * 1024);
    if (result.patch !== undefined) {
        checkText(result.patch, 'patch', 128 * 1024);
        if (result.status !== 'succeeded') throw new TypeError('Failed Dot work cannot return a patch');
    }
    const planResult = result.planResult;
    if (planResult !== undefined) {
        if (result.status !== 'succeeded' || result.patch !== undefined || !validPlanEnvelope(planResult, DOT_AGENT_PLAN_MAX_FILES)) {
            throw new TypeError('Invalid Dot plan result envelope');
        }
    }
    const mergeResult = result.mergeResult;
    if (mergeResult !== undefined && (result.status !== 'succeeded' || result.patch !== undefined || planResult !== undefined || !validMergeEnvelope(mergeResult))) {
        throw new TypeError('Invalid Dot merge result envelope');
    }
    const reviewExecution = checkReviewExecution(result);
    const planRefinementResult = checkPlanRefinementResult(result);
    return {
        ...(planRefinementResult !== undefined && { planRefinementResult }),
        ...(reviewExecution && { reviewExecution }),
        status: result.status, summary: result.summary, ...(result.patch !== undefined ? { patch: result.patch } : {}),
        ...(mergeResult !== undefined ? { mergeResult: { snapshotId: mergeResult.snapshotId, files: mergeResult.files.map(({ path, text }) => ({ path, text })) } } : {}),
        ...(planResult !== undefined ? { planResult: { inputDigest: planResult.inputDigest, files: planResult.files.map(({ path, text }) => ({ path, text })) } } : {}),
    };
}

function leaseDigest(lease: string): string {
    if (typeof lease !== 'string' || !/^[a-f0-9]{64}$/.test(lease)) throw new TypeError('Invalid Dot work lease');
    return createHash('sha256').update(lease).digest('hex');
}

function toWork(row: WorkRow): DotAgentWork {
    const dotSubagentDefaults = row.subagent_defaults_json == null ? undefined : normalizeDotSubagentDefaults(JSON.parse(row.subagent_defaults_json));
    return {
        ...(dotSubagentDefaults && { dotSubagentDefaults }),
        id: row.id, repository: row.repository, kind: row.kind,
        ...(row.merge_snapshot_json != null ? { mergeSnapshot: JSON.parse(row.merge_snapshot_json) as DotMergeSnapshot } : {}),
        ...(row.plan_workspace_json != null ? { planWorkspace: JSON.parse(row.plan_workspace_json) as DotPlanSnapshot } : {}),
        ...(row.base_sha != null ? { baseSha: row.base_sha } : {}),
        ...(row.task_id != null ? { taskId: row.task_id } : {}),
        ...(row.issue_number != null ? { issueNumber: row.issue_number } : {}),
        ...(row.pr_number != null ? { prNumber: row.pr_number } : {}),
        ...(row.response_format != null ? { responseFormat: row.response_format } : {}),
        ...(row.plan_refinement === 1 && { planRefinement: true }),
        prompt: row.prompt, model: row.model, expiresAt: row.work_expires_at,
    };
}

/** Internal handoff between a ProPR agent adapter and the scoped Dot MCP tools.
 * The database is the fence: no process-local locks or check-then-write.
 */
export class DotAgentQueue {
    constructor(private readonly db: Knex, private readonly now = Date.now) {}

    async supportsScheduledReviews(): Promise<boolean> {
        const columns = await this.db(TABLE).columnInfo();
        return Boolean(columns.review_result_timeout_ms && columns.review_request_key);
    }

    async enqueue(work: DotAgentWorkSubmission): Promise<void> {
        const repository = checkWork(work);
        const dotSubagentDefaults = normalizeDotSubagentDefaults(work.dotSubagentDefaults);
        const now = this.now();
        const resultBudget = work.reviewResultTimeoutMs;
        if (work.expiresAt !== undefined && work.expiresAt <= now) throw new TypeError('Dot work deadline is already past');
        const payload = {
            id: work.id, repository, kind: work.kind, base_sha: work.baseSha ?? null,
            task_id: work.taskId ?? null, issue_number: work.issueNumber ?? null,
            pr_number: work.prNumber ?? null, response_format: work.responseFormat ?? null,
            prompt: work.prompt, model: work.model,
            ...refinementColumns(work.planRefinement),
        };
        const planWorkspace = work.planWorkspace;
        // Keep v1 idempotency digests unchanged when there is no plan payload.
        const plan_workspace_json = planWorkspace ? JSON.stringify(planWorkspace) : null;
        const merge_snapshot_json = work.mergeSnapshot ? JSON.stringify(work.mergeSnapshot) : null;
        const subagent_defaults_json = dotSubagentDefaults ? JSON.stringify(dotSubagentDefaults) : null;
        const identity = {
            ...payload, ...identityTiming(work),
            ...(plan_workspace_json && { plan_workspace_json }), ...(merge_snapshot_json && { merge_snapshot_json }),
            ...(subagent_defaults_json && { subagent_defaults_json }),
        };
        const work_digest = createHash('sha256')
            .update(JSON.stringify(identity)).digest('hex');
        await this.purgeOldPayloads(now);
        const admittedAt = work.reviewResultTimeoutMs === undefined ? now : this.now();
        const timing = admissionTiming(work, admittedAt);
        const fields = { ...payload, enqueued_at: admittedAt, plan_workspace_json, merge_snapshot_json, subagent_defaults_json, work_digest };
        if (work.reviewOwner && resultBudget !== undefined) {
            await admitDotReview(this.db, { ...fields, state: 'awaiting', review_result_timeout_ms: resultBudget,
                work_expires_at: admittedAt + DOT_REVIEW_CLAIM_WINDOW_MS }, work.reviewOwner, this.now);
            return;
        }
        const written = await this.db<WorkRow>(TABLE).insert({ ...fields, ...timing })
            .onConflict('id').ignore().returning('id');
        if (written.length > 0) return;
        const existing = await this.db<WorkRow>(TABLE).where({ id: work.id }).first('work_digest');
        if (!existing || existing.work_digest !== work_digest) throw new Error('Dot work id is already in use');
    }

    async claim(repository: string, holder: string, lanes: boolean | DotClaimLanes = false, includeMergeConflicts = false): Promise<DotAgentClaim | null> {
        return this.claimFrom([repository], holder, lanes, includeMergeConflicts);
    }

    /** One oldest work item among the exact monitored repositories supplied by the control plane. */
    async claimFrom(repositories: readonly string[], holder: string, lanes: boolean | DotClaimLanes = false, includeMergeConflicts = false): Promise<DotAgentClaim | null> {
        checkHolder(holder);
        if (!repositories.length) return null;
        const scope = repositories.map(repositoryKey);
        const filter = typeof lanes === 'boolean' ? { includePlanning: lanes, includeMergeConflicts, reviewsOnly: false } : lanes;
        const reviewSupported = await this.supportsScheduledReviews();
        if (filter.reviewsOnly && !reviewSupported) throw new Error('Scheduled Dot review claims are not available');
        const now = this.now();
        const lease = randomBytes(32).toString('hex');
        const candidate = this.db<WorkRow>(TABLE).select('id');
        if (scope.length === 1) candidate.where({ repository: scope[0] });
        // One bound JSON parameter avoids SQLite variable-count limits on large instances.
        else candidate.whereRaw('repository IN (SELECT value FROM json_each(?))', [JSON.stringify(scope)]);
        candidate.where('work_expires_at', '>', now).andWhere(q => {
                q.whereIn('state', reviewSupported ? ['pending', 'awaiting'] : ['pending'])
                    .orWhere(q => q.where('state', 'leased').where('lease_expires_at', '<=', now));
            }).orderBy('enqueued_at', 'asc').orderBy('id', 'asc').limit(1);
        if (!filter.includePlanning) candidate.whereNot('kind', 'plan');
        if (!filter.includeMergeConflicts) candidate.whereNot('kind', 'merge');
        // No inference from PR numbers, hashes, or prompts: old generic analyses have no review budget.
        if (filter.reviewsOnly) candidate.where('kind', 'analyze').whereNotNull('review_result_timeout_ms');
        // Only the first successful claim converts the wait deadline into a result deadline.
        const expiry = reviewSupported ? "case when state = 'awaiting' and attempts = 0 then ? + review_result_timeout_ms else work_expires_at end" : 'work_expires_at';
        const expiryBindings = reviewSupported ? [now] : [];
        // Keep the search and update in one SQLite statement. Reclaiming
        // changes the token even if the same authenticated Dot is polling.
        const [row] = await this.db<WorkRow>(TABLE).where('id', candidate).update({
            state: 'leased', lease_holder: holder, lease_hash: leaseDigest(lease),
            ...(reviewSupported && { work_expires_at: this.db.raw(expiry, expiryBindings) }),
            lease_expires_at: this.db.raw(`min(${expiry}, ?)`, [...expiryBindings, now + LEASE_MS]),
            attempts: this.db.raw('attempts + 1'), progress_json: '[]',
        }).returning('*');
        return row ? {
            ...toWork(row), lease, leaseExpiresAt: row.lease_expires_at!,
            ...(reviewSupported && row.kind === 'analyze' && row.review_result_timeout_ms !== null && { prReview: true }),
        } : null;
    }

    /** Exact checkout authorization, excluding analyses and every other worker lane. */
    async checkoutPin(repository: string, holder: string, id: string, lease: string):
        Promise<{ id: string; repository: string; baseSha: string; expiresAt: number } | null> {
        const row = await this.fenced(repository, holder, { id, lease }, this.now()).where('kind', 'execute')
            .first('id', 'repository', 'base_sha', 'work_expires_at');
        return row?.base_sha ? { id: row.id, repository: row.repository, baseSha: row.base_sha, expiresAt: row.work_expires_at } : null;
    }

    async heartbeat(repository: string, holder: string, id: string, lease: string): Promise<number | null> {
        const now = this.now();
        const [row] = await this.fenced(repository, holder, { id, lease }, now).update({
            lease_expires_at: this.db.raw('min(work_expires_at, max(lease_expires_at, ?))', [now + LEASE_MS]),
        }).returning('lease_expires_at');
        return row?.lease_expires_at ?? null;
    }

    // eslint-disable-next-line max-params -- Same explicit fence arguments as heartbeat, followed by the progress entry.
    async progress(repository: string, holder: string, id: string, lease: string, message: DotAgentProgress): Promise<boolean> {
        checkText(message.message, 'progress message', 2048);
        if (!DOT_AGENT_PROGRESS_STAGES.includes(message.stage)) throw new TypeError('Invalid Dot work progress stage');
        const now = this.now();
        const entry = JSON.stringify({ stage: message.stage, message: message.message, at: now });
        const updated = await this.fenced(repository, holder, { id, lease }, now)
            .whereRaw('json_array_length(progress_json) < ?', [MAX_PROGRESS])
            .update({ progress_json: this.db.raw("json_insert(progress_json, '$[#]', json(?))", [entry]) });
        return updated === 1;
    }

    // eslint-disable-next-line max-params -- Same explicit fence arguments as heartbeat, followed by the outcome.
    async complete(repository: string, holder: string, id: string, lease: string, result: DotAgentResult): Promise<boolean> {
        const outcome = checkResult(result);
        if (outcome.reviewExecution && !await this.supportsScheduledReviews()) return false;
        if (outcome.planRefinementResult !== undefined && !(await this.db(TABLE).columnInfo()).plan_refinement) return false;
        const now = this.now();
        const query = this.fenced(repository, holder, { id, lease }, now);
        if (outcome.reviewExecution) query.where('kind', 'analyze').whereNotNull('review_result_timeout_ms');
        if (outcome.planRefinementResult !== undefined) query.where({ kind: 'analyze', plan_refinement: 1 });
        if (outcome.patch !== undefined) query.where('kind', 'execute').whereNotNull('base_sha');
        if (outcome.planResult) {
            query.where('kind', 'plan').whereRaw("json_extract(plan_workspace_json, '$.inputDigest') = ?", [outcome.planResult.inputDigest]);
        } else if (outcome.mergeResult) {
            query.where('kind', 'merge').whereRaw("json_extract(merge_snapshot_json, '$.snapshotId') = ?", [outcome.mergeResult.snapshotId]);
        } else if (outcome.status === 'succeeded') query.whereNotIn('kind', ['plan', 'merge']);
        const updated = await query.update({
            state: 'completed', result_json: JSON.stringify(outcome), result_status: outcome.status, settled_at: now,
            lease_holder: null, lease_hash: null, lease_expires_at: null,
        });
        return updated === 1;
    }

    async cancel(id: string): Promise<boolean> {
        checkId(id);
        const now = this.now();
        const updated = await this.db<WorkRow>(TABLE).where({ id }).whereIn('state', ['pending', 'awaiting', 'leased'])
            .where('work_expires_at', '>', now).update({
                state: 'cancelled', settled_at: now, lease_holder: null, lease_hash: null, lease_expires_at: null,
            });
        return updated === 1;
    }

    async read(id: string): Promise<DotAgentWorkState | null> {
        checkId(id);
        const row = await this.db<WorkRow>(TABLE).where({ id }).first();
        if (!row) return null;
        const state = row.state === 'awaiting' ? 'pending' : row.state;
        const expired = row.work_expires_at <= this.now() && (state === 'pending' || state === 'leased');
        return {
            ...toWork(row), state: expired ? 'expired' : state, attempts: row.attempts,
            progress: JSON.parse(row.progress_json) as ProgressEntry[],
            result: row.result_json ? JSON.parse(row.result_json) as DotAgentResult : null,
            resultStatus: row.result_status, payloadPurged: row.payload_purged_at !== null,
        };
    }

    private async purgeOldPayloads(now: number): Promise<void> {
        const cutoff = now - PAYLOAD_RETENTION_MS;
        const old = this.db<WorkRow>(TABLE).select('id').whereNull('payload_purged_at').andWhere(q => {
            q.where('settled_at', '<=', cutoff)
                .orWhere(q => q.whereIn('state', ['pending', 'awaiting', 'leased']).where('work_expires_at', '<=', cutoff));
        }).limit(PURGE_LIMIT);
        await this.db<WorkRow>(TABLE).whereIn('id', old).update({
            prompt: '', plan_workspace_json: null, merge_snapshot_json: null, subagent_defaults_json: null,
            progress_json: '[]', result_json: null, payload_purged_at: now,
            lease_holder: null, lease_hash: null, lease_expires_at: null,
        });
    }

    private fenced(repository: string, holder: string, { id, lease }: { id: string; lease: string }, now: number) {
        checkId(id);
        checkHolder(holder);
        return this.db<WorkRow>(TABLE).where({
            id, repository: repositoryKey(repository), state: 'leased',
            lease_holder: holder, lease_hash: leaseDigest(lease),
        }).where('lease_expires_at', '>', now).where('work_expires_at', '>', now);
    }
}
