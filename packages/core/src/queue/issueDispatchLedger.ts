import { randomUUID } from 'node:crypto';
import { finishDurableIssueWithLocalStopObservation } from '../git/worktreeAttemptAuthority.js';
import type { StagedLocalWorktreeStop } from '../agents/runtime/stagedWorktreeLocalStop.js';
import { enrollIssueWorktreeClaim } from './issueDispatchWorktreeAuthority.js';
import type { Knex } from 'knex';
import { readIssueDispatchMode } from './issueDispatchCutover.js';
import type { DispatchProcessIdentity } from './issueDispatchProcessProof.js';
import type { OrdinaryObservedIssue } from './ordinaryIssueQueueLabelObservations.js';
import type { OrdinaryRankProgress, OrdinaryRankFence } from './ordinaryIssueQueueRankProgress.js';
import type { OrdinaryIssueQueueSnapshot, OrdinaryQueueDelivery } from './ordinaryIssueQueueLedger.js';

const SLOTS = 'issue_dispatch';
const ATTEMPTS = 'issue_dispatch_attempts';
const JOBS = 'issue_dispatch_jobs';
const LABEL_RECEIPTS = 'issue_dispatch_label_receipts';
export const CONNECT_ISSUE_LABEL_RECEIPTS = 'connect_issue_label_receipts';

export interface ConnectIssueLabelReceiptRow {
    installation_id: string;
    delivery_id: string;
    binding: string;
    seat_consumed: boolean;
}

export interface DispatchIdentity { issue: string; generation: number; dispatch_id: string }
interface Attempt { id: string; issue: string; generation: number; request_key: string; intent: string; started_at: number | null; settled_at: number | null }
type Outcome = 'completed' | 'failed' | 'refused';
interface Job {
    id: string; dispatch_id: string; execution_key: string; kind: 'parent' | 'execution'; payload: string;
    effects_started_at: number | null; provider_retry_error: string | null;
    effects_owner: string | null; runtime_started_at: number | null; runtime_stopped_at: number | null; restart_attestation: string | null;
    state: 'pending' | 'running' | Outcome; claim_token: string | null; run_key: string | null; published_at: number | null; reason: string | null;
    handoff_from: string | null; not_before: number | null; hold_until: number | null; last_finished_claim: string | null; runtime_payload: string | null; task_key: string | null;
}

type Accepted = { outcome: 'accepted' | 'replay'; identity: DispatchIdentity; jobId: string };
type Reservation = Accepted | { outcome: 'busy' | 'stale' };
interface Request {
    /** Canonical provider / repository identity and issue number. */
    issue: string;
    jobPrefix: string;
    /** Capture before preparing this intent; a later generation must not inherit stale work. */
    observedGeneration: number;
    /** Stable for the ingress event, different for an independent re-trigger. */
    requestKey: string;
    intent: unknown;
    parentPayload: unknown;
    requireDurable?: boolean;
    connectLabelReceipt?: ConnectIssueLabelReceiptRow;
}
export interface DispatchOwnership { identity: DispatchIdentity; jobId: string; token: string }
type Bind = (trx: Knex.Transaction, identity: DispatchIdentity) => Promise<void>;
export interface DispatchSettlement { intent: unknown; startedAt: number | null; jobs: readonly Job[] }
export type DispatchProjection = (trx: Knex.Transaction, identity: DispatchIdentity, evidence: DispatchSettlement) => Promise<void>;
const encode = (value: unknown) => JSON.stringify(value ?? null);
const identityOf = (a: Attempt): DispatchIdentity => ({ issue: a.issue, generation: a.generation, dispatch_id: a.id });

/** SQLite-only transitions. Queue, GitHub and runner I/O never belong in the
 * supplied bind/project callbacks, which are projections on this transaction. */
export function issueDispatchLedger(database: Knex, now = Date.now) {
    async function readGeneration(issue: string): Promise<number> {
        const slot = await database<DispatchIdentity>(SLOTS).where({ issue }).first('generation');
        return slot?.generation ?? 0;
    }

    // First statement is a write, not a read followed by a lock upgrade.
    // It serializes claims across separate SQLite connections.
    async function reserve(input: Request, bind?: Bind): Promise<Reservation> {
        return database.transaction(async trx => {
            await trx<DispatchIdentity>(SLOTS).insert({ issue: input.issue, generation: 0 }).onConflict('issue').ignore();
            // The durable/legacy switch uses SQLite too. Check beneath the
            // writer lock, not only in the producer's earlier preparation.
            if ((input.requireDurable || input.connectLabelReceipt) && await readIssueDispatchMode(trx) !== 'durable') {
                throw new Error('Issue dispatch is not in durable mode');
            }
            const prior = await trx<Attempt>(ATTEMPTS).where({ issue: input.issue, request_key: input.requestKey }).first()
                ?? (input.requestKey.startsWith('github-label:') ? await trx<Attempt>(ATTEMPTS)
                    .whereIn('id', trx(LABEL_RECEIPTS).where({ issue: input.issue, request_key: input.requestKey }).select('dispatch_id'))
                    .first() : undefined);
            if (prior) {
                const parent = await trx<Job>(JOBS).where({ dispatch_id: prior.id, kind: 'parent' }).first('id');
                if (!parent) throw new Error('Issue dispatch receipt has no parent');
                return { outcome: 'replay', identity: identityOf(prior), jobId: parent.id };
            }
            const slot = await trx<DispatchIdentity>(SLOTS).where({ issue: input.issue }).first();
            if (!slot) throw new Error('Issue dispatch slot missing');
            if (slot.dispatch_id) return { outcome: 'busy' };
            if (slot.generation !== input.observedGeneration) return { outcome: 'stale' };
            const id = randomUUID();
            const generation = slot.generation + 1;
            const jobId = `${input.jobPrefix}-${id}`;
            const identity = { issue: input.issue, generation, dispatch_id: id };
            await trx<Attempt>(ATTEMPTS).insert({ id, issue: input.issue, generation, request_key: input.requestKey, intent: encode(input.intent) });
            await trx<Job>(JOBS).insert({ id: jobId, dispatch_id: id, execution_key: 'parent', kind: 'parent', payload: encode(input.parentPayload), state: 'pending' });
            await bind?.(trx, identity);
            if (input.connectLabelReceipt) {
                // Commit the billable ACK with its parent outbox row, not with a later Redis publish.
                await trx(CONNECT_ISSUE_LABEL_RECEIPTS).insert({ ...input.connectLabelReceipt, dispatch_id: id });
            }
            const advanced = await trx<DispatchIdentity>(SLOTS)
                .where({ issue: input.issue, generation: input.observedGeneration }).whereNull('dispatch_id').update(identity);
            if (advanced !== 1) throw new Error('Issue dispatch generation changed inside reservation');
            return { outcome: 'accepted', identity, jobId };
        });
    }

    const slotMatches = (db: Knex, identity: DispatchIdentity) => db<DispatchIdentity>(SLOTS).where(identity).select('dispatch_id');
    const exactJob = (db: Knex, identity: DispatchIdentity, jobId: string) => db<Job>(JOBS).where({ id: jobId }).whereIn('dispatch_id', slotMatches(db, identity));
    const ready = (db: Knex, identity: DispatchIdentity, jobId: string) => exactJob(db, identity, jobId)
        .where({ state: 'pending' }).where(q => q.whereNull('not_before').orWhere('not_before', '<=', now()))
        .where(q => q.whereNull('hold_until').orWhere('hold_until', '<=', now()));
    const ownedJob = (db: Knex, owner: DispatchOwnership) => exactJob(db, owner.identity, owner.jobId)
        .where({ state: 'running', claim_token: owner.token }).whereNull('last_finished_claim');

    /** Staged: register this exact child after effects admission, before host work. */
    const enrollWorktreeOwner = (owner: DispatchOwnership, processIdentity: DispatchProcessIdentity | null) =>
        enrollIssueWorktreeClaim(database, owner, processIdentity);

    /** Admission is a single fenced write, including before a publish ACK. A
     * second delivery, or an expired lease without proof of termination, cannot
     * replace a live claim. runKey is the durable identity used by the executor. */
    async function admit(identity: DispatchIdentity, jobId: string, runKey: string): Promise<DispatchOwnership | null> {
        const token = randomUUID();
        const claimed = await ready(database, identity, jobId)
            .where(q => q.whereNull('run_key').orWhere({ run_key: runKey }))
            .update({ state: 'running', claim_token: token, run_key: runKey, published_at: database.raw('coalesce(published_at, ?)', [now()]) });
        return claimed ? { identity, jobId, token } : null;
    }

    /** Workers execute the stored payload, never the copy carried by Redis.
     * Returning from the same UPDATE closes the claim-to-payload read window. */
    async function claimFrom(client: Knex, { identity, jobId, kind }: OrdinaryQueueDelivery, runKey: string) {
        const token = randomUUID();
        const [claimed] = await ready(client, identity, jobId).where({ kind })
            .where(q => q.whereNull('run_key').orWhere({ run_key: runKey }))
            .update({ state: 'running', claim_token: token, run_key: runKey, published_at: client.raw('coalesce(published_at, ?)', [now()]) })
            .returning(['payload', 'runtime_payload']);
        return claimed ? { owner: { identity, jobId, token }, payload: JSON.parse(claimed.runtime_payload ?? claimed.payload) as unknown } : null;
    }

    const claimDelivery = (identity: DispatchIdentity, jobId: string, kind: Job['kind'], runKey: string) => claimFrom(database, { identity, jobId, kind }, runKey);
    const ordinaryQueueSnapshot = async (identity: DispatchIdentity, jobId: string, kind: Job['kind']) =>
        (await import('./ordinaryIssueQueueLedger.js')).readOrdinaryIssueQueueSnapshot(database, { identity, jobId, kind }, now());

    async function recordOrdinaryQueueLabels(snapshot: OrdinaryIssueQueueSnapshot, issues: OrdinaryObservedIssue[]) {
        if (!snapshot.settings.priorityLabels.length || !issues.length) return;
        const { recordOrdinaryQueueLabelObservations } = await import('./ordinaryIssueQueueLabelObservations.js');
        await recordOrdinaryQueueLabelObservations(database, snapshot.repository, issues, { workerRevision: snapshot.labelRevision });
    }

    const loadOrdinaryQueueRanks = async (snapshot: OrdinaryIssueQueueSnapshot) =>
        (await import('./ordinaryIssueQueueRankProgress.js')).loadOrdinaryRankProgress(database, snapshot, now());
    const beginOrdinaryQueueRanks = async (delivery: OrdinaryQueueDelivery, snapshot: OrdinaryIssueQueueSnapshot) =>
        (await import('./ordinaryIssueQueueRankProgress.js')).beginOrdinaryRankProgress(database, delivery, snapshot, now);
    const recordOrdinaryQueueRanks = async (delivery: OrdinaryQueueDelivery, snapshot: OrdinaryIssueQueueSnapshot, delta: OrdinaryRankProgress) =>
        (await import('./ordinaryIssueQueueRankProgress.js')).saveOrdinaryRankProgress(database, delivery, snapshot, { delta, now });

    async function claimOrdinaryDelivery(delivery: OrdinaryQueueDelivery, runKey: string, snapshot: OrdinaryIssueQueueSnapshot | null, proof?: number | { deadlineAt?: number; stillCurrent?: () => boolean; rankFence?: OrdinaryRankFence }) {
        const { identity, jobId, kind } = delivery;
        const { readOrdinaryIssueQueueSnapshot, sameOrdinaryIssueQueueSnapshot } = await import('./ordinaryIssueQueueLedger.js');
        const { rankWaveCurrent, consumeRankWave } = await import('./ordinaryIssueQueueRankProgress.js');
        return database.transaction(async trx => {
            // First statement acquires the writer lock without altering the receipt.
            if (!await ready(trx, identity, jobId).where({ kind }).where(q => q.whereNull('run_key').orWhere({ run_key: runKey }))
                .update({ state: 'pending' })) return { outcome: 'stale' as const };
            const current = await readOrdinaryIssueQueueSnapshot(trx, delivery, now());
            const deadlineAt = typeof proof === 'number' ? proof : proof?.deadlineAt;
            const rankFence = typeof proof === 'object' ? proof.rankFence : undefined;
            const staleRankWave = rankFence && (!current || !await rankWaveCurrent(trx, current, rankFence, now()));
            const staleObservation = typeof proof === 'object' && proof.stillCurrent && !proof.stillCurrent();
            if (!sameOrdinaryIssueQueueSnapshot(snapshot, current) || staleObservation || staleRankWave || (deadlineAt !== undefined && performance.now() >= deadlineAt)) {
                return { outcome: 'changed' as const };
            }
            const claimed = await claimFrom(trx, delivery, runKey);
            if (claimed) await consumeRankWave(trx, current);
            return claimed ? { outcome: 'claimed' as const, claimed } : { outcome: 'stale' as const };
        });
    }

    /** Keep an unavailable/blocking dependency wait across Redis loss/restart.
     * This is not a new occurrence or an effects-started retry. */
    async function holdOrdinaryDelivery(identity: DispatchIdentity, jobId: string, kind: Job['kind'], until: number) {
        return Boolean(await ready(database, identity, jobId).where({ kind })
            .where(q => q.whereNull('run_key').orWhere({ run_key: jobId })).update({ hold_until: until }));
    }

    async function deferredUntil(identity: DispatchIdentity, jobId: string, kind: Job['kind']): Promise<number | null> {
        const job = await exactJob(database, identity, jobId).where({ state: 'pending', kind })
            .first('not_before', 'hold_until');
        const releaseAt = Math.max(job?.not_before ?? 0, job?.hold_until ?? 0);
        return releaseAt > now() ? releaseAt : null;
    }

    /** A delivery whose claim lost a concurrent hold must not acknowledge
     * the still-pending transport as stale. Return only the exact claimable
     * receipt; an incompatible/retired/owned delivery is genuinely stale. */
    async function pendingDeliveryState(identity: DispatchIdentity, jobId: string, kind: Job['kind']): Promise<{ releaseAt: number } | null> {
        const job = await exactJob(database, identity, jobId).where({ state: 'pending', kind })
            .where(q => q.whereNull('run_key').orWhere({ run_key: jobId })).first('not_before', 'hold_until');
        return job ? { releaseAt: Math.max(job.not_before ?? 0, job.hold_until ?? 0) } : null;
    }

    /** The processor must win this CAS before touching task state, GitHub or
     * an executor. Recovery can revoke a claim on the other side of the CAS
     * even if the old process wakes up after losing its queue lock. */
    async function beginEffects(owner: DispatchOwnership, processIdentity?: DispatchProcessIdentity | null): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).whereNull('effects_started_at').update({
            effects_started_at: now(),
            ...(processIdentity === undefined ? {} : { effects_owner: processIdentity ? encode(processIdentity) : null,
                runtime_started_at: null, runtime_stopped_at: null, restart_attestation: null }),
        }));
    }

    async function runningClaims(): Promise<{ owner: DispatchOwnership; effectsStarted: boolean }[]> {
        const rows = await database<Job>(JOBS)
            .join<DispatchIdentity>(SLOTS, `${JOBS}.dispatch_id`, `${SLOTS}.dispatch_id`)
            .where(`${JOBS}.state`, 'running')
            .select<{ issue: string; generation: number; dispatch_id: string; id: string; claim_token: string; effects_started_at: number | null }[]>(
                `${SLOTS}.issue`, `${SLOTS}.generation`, `${SLOTS}.dispatch_id`, `${JOBS}.id`, `${JOBS}.claim_token`, `${JOBS}.effects_started_at`,
            );
        return rows.map(({ issue, generation, dispatch_id, id, claim_token, effects_started_at }) => ({
            owner: { identity: { issue, generation, dispatch_id }, jobId: id, token: claim_token },
            effectsStarted: effects_started_at !== null,
        }));
    }

    async function markUnresolved(owner: DispatchOwnership, reason: string): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).whereNull('reason').update({ reason }));
    }

    async function revokeBeforeEffects(owner: DispatchOwnership): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).whereNull('effects_started_at')
            .update({ state: 'pending', claim_token: null }));
    }

    /** Ordinary intake must see a projected app label as a receipt of the
     * request that already owns it, including after the slot was released. */
    async function recordProjectedLabel(owner: DispatchOwnership, key: string): Promise<boolean> {
        if (!/^github-label:[1-9][0-9]*$/.test(key)) throw new Error('Invalid projected issue label receipt');
        return database.transaction(async trx => {
            if (!await ownedJob(trx, owner).where({ kind: 'parent' }).update({ claim_token: owner.token })) return false;
            await trx(LABEL_RECEIPTS).insert({ issue: owner.identity.issue, request_key: key, dispatch_id: owner.identity.dispatch_id })
                .onConflict(['issue', 'request_key']).ignore();
            return true;
        });
    }

    type Child = { key: string; payload: unknown };
    async function writeChildren(trx: Knex.Transaction, owner: DispatchOwnership, children: readonly Child[]) {
        for (const { key, payload } of children) {
            await trx<Job>(JOBS).insert({
                id: `${owner.jobId}-${randomUUID()}`, dispatch_id: owner.identity.dispatch_id,
                execution_key: `child:${key}`, kind: 'execution', payload: encode(payload), state: 'pending',
            }).onConflict(['dispatch_id', 'execution_key']).ignore();
        }
    }

    async function registerChildren(owner: DispatchOwnership, children: readonly Child[]): Promise<boolean> {
        return database.transaction(async trx => {
            const parent = await ownedJob(trx, owner).where({ kind: 'parent' }).update({ claim_token: owner.token });
            if (!parent) return false;
            await writeChildren(trx, owner, children);
            return true;
        });
    }

    /** Publish the full matrix decision and end the parent in one transaction.
     * A restart sees either both or neither, never orphaned live children
     * behind a permanently claimed parent that already made its decision. */
    async function completeParent(owner: DispatchOwnership, children: readonly Child[], bind?: Bind): Promise<boolean> {
        return database.transaction(async trx => {
            const parent = await ownedJob(trx, owner).where({ kind: 'parent' })
                .update({ state: 'completed', claim_token: null });
            if (!parent) return false;
            await writeChildren(trx, owner, children);
            await bind?.(trx, owner.identity);
            return true;
        });
    }

    /** Store worker-owned deferral metadata separately from immutable intake.
     * A stale job or oldest worker cannot change the restart snapshot. */
    async function saveRuntimePayload(owner: DispatchOwnership, payload: unknown): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).update({ runtime_payload: encode(payload) }));
    }

    /** Bind the exact task from the production executor before it produces
     * side effects. This ID can survive a capacity deferral or requeue. */
    async function bindTask(owner: DispatchOwnership, task: string, bind?: Bind): Promise<boolean> {
        return database.transaction(async trx => {
            const updated = await ownedJob(trx, owner).where({ kind: 'execution' })
                .where(q => q.whereNull('task_key').orWhere({ task_key: task }))
                .update({ task_key: task });
            if (!updated) return false;
            await bind?.(trx, owner.identity);
            return true;
        });
    }

    /** At the entry to actual execution, not while dispatching a matrix. */
    async function recordExecutionStart(owner: DispatchOwnership, checkpoint?: true): Promise<boolean> {
        if (checkpoint) return database.transaction(async trx => {
            const startedAt = now();
            const updated = await ownedJob(trx, owner).where({ kind: 'execution' }).whereNotNull('effects_started_at')
                .whereNotNull('task_key').whereNull('runtime_started_at').update({ runtime_started_at: startedAt });
            if (!updated) return false;
            await trx<Attempt>(ATTEMPTS).where({ id: owner.identity.dispatch_id })
                .update({ started_at: trx.raw('coalesce(started_at, ?)', [startedAt]) });
            return true;
        });
        const child = ownedJob(database, owner).where({ kind: 'execution' }).select('dispatch_id');
        return Boolean(await database<Attempt>(ATTEMPTS).whereIn('id', child)
            .update({ started_at: database.raw('coalesce(started_at, ?)', [now()]) }));
    }

    /** Persist only after the actual runtime wrapper returned verified stop
     * evidence. This takes away no claim and is never a retry by itself. */
    async function recordExecutionStop(owner: DispatchOwnership): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).where({ kind: 'execution' }).whereNotNull('runtime_started_at')
            .whereNull('runtime_stopped_at').update({ runtime_stopped_at: now() }));
    }

    async function finish(owner: DispatchOwnership, state: Outcome | 'withdrawal_interrupted', detail: string | null = null): Promise<boolean> {
        if (state === 'withdrawal_interrupted') {
            // The preflight callback exited after it could have written a
            // cancellation but before any agent launch. Retire this exact
            // claim, leaving the job occupied for task reconciliation only.
            // Neither the old worker nor a redelivery can launch this child.
            return Boolean(detail && await ownedJob(database, owner).where({ kind: 'execution', task_key: detail })
                .whereNotNull('effects_started_at').whereNull('runtime_started_at').whereNull('runtime_stopped_at')
                .whereNull('provider_retry_error').whereNull('restart_attestation')
                .update({ last_finished_claim: owner.token, reason: state }));
        }
        return Boolean(await ownedJob(database, owner).update({ state, reason: detail, claim_token: null }));
    }

    /** The worker completed all child effects and confirmed its provider
     * stopped. This records the retry obligation before asking the existing
     * replacement policy to mint the successor task. */
    async function recordProviderRetry(owner: DispatchOwnership, taskId: string, error: string): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).where({ kind: 'execution', task_key: taskId })
            .whereNull('provider_retry_error').update({ provider_retry_error: error }));
    }

    async function pendingProviderRetries() {
        const rows = await database<Job>(JOBS)
            .join<DispatchIdentity>(SLOTS, `${JOBS}.dispatch_id`, `${SLOTS}.dispatch_id`)
            .where(`${JOBS}.state`, 'running').whereNotNull('provider_retry_error')
            .select<{ issue: string; generation: number; dispatch_id: string; id: string; claim_token: string; task_key: string; provider_retry_error: string }[]>(
                `${SLOTS}.issue`, `${SLOTS}.generation`, `${SLOTS}.dispatch_id`, `${JOBS}.id`, 'claim_token', 'task_key', 'provider_retry_error',
            );
        return rows.map(({ issue, generation, dispatch_id, id, claim_token, task_key, provider_retry_error }) => ({
            owner: { identity: { issue, generation, dispatch_id }, jobId: id, token: claim_token },
            taskId: task_key, error: provider_retry_error,
        }));
    }

    /**
     * Accept a replacement only after the current executor has exited. The
     * predecessor and its single delayed successor commit together. Retrying
     * an uncertain commit with the same claim retrieves its original receipt.
     * The old job stays in BullMQ for inspection and cannot run again.
     */
    async function handoffExecution(
        owner: DispatchOwnership, next: { payload: unknown; notBefore: number; reason: string; successorId?: string },
    ): Promise<{ outcome: 'accepted' | 'replay'; jobId: string } | { outcome: 'stale' }> {
        if (!Number.isSafeInteger(next.notBefore) || next.notBefore < 0) throw new RangeError('Invalid dispatch handoff time');
        return database.transaction(async trx => {
            const finished = await ownedJob(trx, owner).where({ kind: 'execution' })
                .update({ state: 'failed', reason: next.reason, claim_token: null, last_finished_claim: owner.token });
            if (!finished) {
                const earlier = await trx<Job>(JOBS).where({
                    id: owner.jobId, dispatch_id: owner.identity.dispatch_id, last_finished_claim: owner.token,
                }).first('id');
                const attempt = earlier && await trx<Attempt>(ATTEMPTS).where({
                    id: owner.identity.dispatch_id, issue: owner.identity.issue, generation: owner.identity.generation,
                }).first('id');
                const successor = attempt && await trx<Job>(JOBS).where({
                    dispatch_id: owner.identity.dispatch_id, handoff_from: owner.jobId,
                }).first('id');
                return successor && (!next.successorId || successor.id === next.successorId)
                    ? { outcome: 'replay', jobId: successor.id } : { outcome: 'stale' };
            }
            const jobId = next.successorId ?? `issue-handoff-${randomUUID()}`;
            await trx<Job>(JOBS).insert({
                id: jobId, dispatch_id: owner.identity.dispatch_id, execution_key: `handoff:${owner.jobId}`,
                kind: 'execution', state: 'pending', payload: encode(next.payload), handoff_from: owner.jobId, not_before: next.notBefore,
            });
            return { outcome: 'accepted', jobId };
        });
    }

    /** Call only when the processor exited or proved it never launched. A
     * timeout or missing BullMQ job does not constitute that proof. */
    async function allowRetry(owner: DispatchOwnership, notBefore: number | null = null): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).update({ state: 'pending', claim_token: null, hold_until: notBefore, effects_started_at: null }));
    }

    /** Failed projections roll back the settlement marker and keep the slot
     * busy. Repeating settlement after restart replays only the transaction. */
    async function settle(identity: DispatchIdentity, project: DispatchProjection): Promise<boolean> {
        return database.transaction(async trx => {
            if (!await trx<DispatchIdentity>(SLOTS).where(identity).update({ generation: identity.generation })) return false;
            const jobs = await trx<Job>(JOBS).where({ dispatch_id: identity.dispatch_id });
            if (!jobs.some(job => job.kind === 'parent') || jobs.some(job => ['pending', 'running'].includes(job.state))) return false;
            const attempt = await trx<Attempt>(ATTEMPTS).where({ id: identity.dispatch_id, settled_at: null }).first();
            if (!attempt) return false;
            await project(trx, identity, { intent: JSON.parse(attempt.intent), startedAt: attempt.started_at, jobs });
            await trx<Attempt>(ATTEMPTS).where({ id: attempt.id }).update({ settled_at: now() });
            await trx(SLOTS).where(identity).update({ dispatch_id: null });
            return true;
        });
    }

    async function unsettled(): Promise<DispatchIdentity[]> {
        return database<DispatchIdentity>(SLOTS).whereNotNull('dispatch_id').select('issue', 'generation', 'dispatch_id');
    }

    /** Sweep only slots that can settle. The transactional recheck in
     * `settle` is still authoritative if a concurrent worker updates one. */
    async function readyForSettlement(limit = 50): Promise<DispatchIdentity[]> {
        return database<DispatchIdentity>(SLOTS).whereNotNull('dispatch_id')
            .whereNotExists(database<Job>(JOBS).select('id').whereRaw(`${JOBS}.dispatch_id = ${SLOTS}.dispatch_id`)
                .whereIn('state', ['pending', 'running']))
            .orderBy('issue').select('issue', 'generation', 'dispatch_id').limit(limit);
    }

    async function publishPending(
        deliver: (item: { identity: DispatchIdentity; jobId: string; kind: Job['kind']; payload: unknown; notBefore: number | null; holdUntil: number | null; previouslyPublished: boolean },
            stillPending: () => Promise<boolean>) => Promise<void>,
        { includePublished = false, dispatchId }: { includePublished?: boolean; dispatchId?: string } = {},
    ): Promise<void> {
        const query = database<Job>(JOBS).where({ state: 'pending' })
            .whereIn('dispatch_id', database(SLOTS).whereNotNull('dispatch_id').select('dispatch_id'));
        if (!includePublished) void query.whereNull('published_at');
        if (dispatchId !== undefined) void query.where({ dispatch_id: dispatchId });
        const pending = await query;
        const errors: unknown[] = [];
        for (const job of pending) {
            const owner = await database<DispatchIdentity>(SLOTS).where({ dispatch_id: job.dispatch_id }).first();
            if (!owner) continue;
            const candidate = exactJob(database, owner, job.id).where({ state: 'pending' });
            if (!includePublished) void candidate.whereNull('published_at');
            const current = await candidate.first('published_at', 'hold_until');
            if (!current) continue;
            try {
                await deliver({
                    identity: owner, jobId: job.id, kind: job.kind, payload: JSON.parse(job.payload), notBefore: job.not_before,
                    holdUntil: current.hold_until, previouslyPublished: current.published_at !== null,
                }, async () => Boolean(await exactJob(database, owner, job.id).where({ state: 'pending' }).first('id')));
                // A late ACK cannot change execution state or a successor.
                await exactJob(database, owner, job.id).whereNull('published_at').update({ published_at: now() });
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length) throw new AggregateError(errors, 'Could not publish one or more issue dispatch jobs');
    }

    const finishWithLocalStopObservation = (owner: DispatchOwnership, stop: StagedLocalWorktreeStop, detail: string) =>
        finishDurableIssueWithLocalStopObservation(database, owner, stop, { detail, now: now() });

    return { finishWithLocalStopObservation, readGeneration, reserve, admit, claimDelivery, ordinaryQueueSnapshot, recordOrdinaryQueueLabels, loadOrdinaryQueueRanks, beginOrdinaryQueueRanks, recordOrdinaryQueueRanks, claimOrdinaryDelivery, holdOrdinaryDelivery, enrollWorktreeOwner, deferredUntil, pendingDeliveryState, beginEffects, runningClaims, markUnresolved, revokeBeforeEffects, recordProjectedLabel, registerChildren, completeParent, saveRuntimePayload, bindTask, recordExecutionStart, recordExecutionStop, finish, recordProviderRetry, pendingProviderRetries, handoffExecution, allowRetry, settle, unsettled, readyForSettlement, publishPending };
}
