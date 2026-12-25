import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { WorktreeOwnerFence } from '../git/worktreeAttemptAuthority.js';
import type { DispatchOwnership } from './issueDispatchLedger.js';
import { parseDispatchProcessIdentity, type DispatchProcessIdentity } from './issueDispatchProcessProof.js';

export const DURABLE_ISSUE_WORKTREE_OWNER_PREFIX = 'durable-issue:';
export interface DurableIssueWorktreeClaim {
    readonly owner: DispatchOwnership;
    readonly processIdentity: DispatchProcessIdentity;
}

declare const admissionBrand: unique symbol;
/** Opaque in-memory proof; no token or verifier callback is exposed on the handle. */
export interface DurableIssueWorktreeAdmission { readonly [admissionBrand]: true }
interface IssuedAdmission {
    database: Knex;
    fence: WorktreeOwnerFence;
    claim: DurableIssueWorktreeClaim;
}
const admissions = new WeakMap<DurableIssueWorktreeAdmission, IssuedAdmission>();

export function snapshotDurableWorktreeClaim(owner: DispatchOwnership, processIdentity: DispatchProcessIdentity): DurableIssueWorktreeClaim {
    return { owner: { ...owner, identity: { ...owner.identity } }, processIdentity: { ...processIdentity } };
}

export function durableWorktreeRuntimeIdentity(claim: DurableIssueWorktreeClaim): string {
    const { identity, jobId, token } = claim.owner;
    return DURABLE_ISSUE_WORKTREE_OWNER_PREFIX + createHash('sha256').update('propr:issue-worktree-claim:v1\0')
        .update(JSON.stringify([identity.issue, identity.generation, identity.dispatch_id, jobId, token])).digest('hex');
}

/** Exact current durable execution, including the authoritative no-handoff boundary. */
export async function verifyDurableWorktreeClaim(tx: Knex.Transaction, claim: DurableIssueWorktreeClaim, requireTask: boolean): Promise<boolean> {
    const { owner, processIdentity: actual } = claim;
    const row = await tx('issue_dispatch_jobs as job').join('issue_dispatch as slot', 'job.dispatch_id', 'slot.dispatch_id')
        .where({ 'job.id': owner.jobId, 'job.dispatch_id': owner.identity.dispatch_id, 'job.state': 'running', 'job.claim_token': owner.token,
            'job.kind': 'execution', 'slot.issue': owner.identity.issue, 'slot.generation': owner.identity.generation })
        .whereNull('job.last_finished_claim').whereNull('job.handoff_from').whereNotNull('job.effects_started_at')
        .first('job.effects_owner', 'job.task_key');
    const record = row && parseDispatchProcessIdentity(row.effects_owner);
    return Boolean(record && record.bootId === actual.bootId && record.pidNamespace === actual.pidNamespace
        && record.pid === actual.pid && record.start === actual.start && (!requireTask || row.task_key));
}

/** Called only after the root transaction has durably enrolled this fence. */
export function issueDurableWorktreeAdmission(database: Knex, fence: WorktreeOwnerFence, claim: DurableIssueWorktreeClaim): DurableIssueWorktreeAdmission {
    const admission = Object.freeze({}) as DurableIssueWorktreeAdmission;
    admissions.set(admission, { database, fence: { ...fence }, claim: snapshotDurableWorktreeClaim(claim.owner, claim.processIdentity) });
    return admission;
}

/** Verify the issued proof against the actual persisted fence, in the same writer transaction. */
export async function verifyDurableWorktreeAdmission(database: Knex, tx: Knex.Transaction, owner: WorktreeOwnerFence,
    admission: DurableIssueWorktreeAdmission): Promise<boolean> {
    const record = admissions.get(admission);
    return Boolean(record && record.database === database && owner.kind === 'attempt' && record.fence.kind === owner.kind
        && record.fence.generation === owner.generation && record.fence.runtimeIdentity === owner.runtimeIdentity
        && durableWorktreeRuntimeIdentity(record.claim) === owner.runtimeIdentity
        && await verifyDurableWorktreeClaim(tx, record.claim, true));
}

/** Bind terminal receipt to the exact dispatch argument, not merely any current admission. */
export function matchesDurableWorktreeDispatch(database: Knex, admission: DurableIssueWorktreeAdmission, owner: DispatchOwnership): boolean {
    const record = admissions.get(admission);
    const expected = record?.claim.owner;
    return Boolean(record?.database === database && expected && expected.jobId === owner.jobId && expected.token === owner.token
        && expected.identity.issue === owner.identity.issue && expected.identity.dispatch_id === owner.identity.dispatch_id
        && expected.identity.generation === owner.identity.generation);
}
