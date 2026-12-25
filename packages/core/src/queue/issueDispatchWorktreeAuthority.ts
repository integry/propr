import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { IssueWorktreeAuthority } from '../git/repoManager.js';
import { beginWorktreeOwner, checkWorktreeOwnerAdmission, DURABLE_ISSUE_WORKTREE_OWNER_PREFIX, type VerifyWorktreeAdmission } from '../git/worktreeAttemptAuthority.js';
import { parseDispatchProcessIdentity, type DispatchProcessIdentity } from './issueDispatchProcessProof.js';
import type { DispatchOwnership } from './issueDispatchLedger.js';

export interface DurableIssueWorktreeAuthority extends IssueWorktreeAuthority {
    verifyAdmission: VerifyWorktreeAdmission;
}

type OwnedExecutionQuery = (tx: Knex.Transaction, claim: DispatchOwnership) => Knex.QueryBuilder;

function sameProcess(record: DispatchProcessIdentity | null, actual: DispatchProcessIdentity): boolean {
    return Boolean(record && record.bootId === actual.bootId && record.pidNamespace === actual.pidNamespace
        && record.pid === actual.pid && record.start === actual.start);
}

/**
 * The ledger supplies its exact current-execution query, not task history or a
 * second database. Both enrollment and each reservation verify the current claim
 * under the authority writer transaction. The token is not stored in the new
 * table; the domain-separated fingerprint identifies this immutable claim only.
 */
export async function enrollIssueWorktreeClaim(database: Knex, owner: DispatchOwnership,
    processIdentity: DispatchProcessIdentity | null, ownedExecution: OwnedExecutionQuery): Promise<DurableIssueWorktreeAuthority | null> {
    if (!processIdentity) return null;
    const claim = { ...owner, identity: { ...owner.identity } };
    const process = { ...processIdentity };
    const verifyClaim = async (tx: Knex.Transaction, requireTask: boolean) => {
        const row = await ownedExecution(tx, claim).first('effects_owner', 'task_key');
        return Boolean(row && sameProcess(parseDispatchProcessIdentity(row.effects_owner), process) && (!requireTask || row.task_key));
    };
    const fingerprint = createHash('sha256').update('propr:issue-worktree-claim:v1\0')
        .update(JSON.stringify([claim.identity.issue, claim.identity.generation, claim.identity.dispatch_id, claim.jobId, claim.token])).digest('hex');
    const fence = await beginWorktreeOwner(database, 'attempt', `${DURABLE_ISSUE_WORKTREE_OWNER_PREFIX}${fingerprint}`, tx => verifyClaim(tx, false));
    return fence ? Object.freeze({ database, owner: Object.freeze(fence), verifyAdmission: (tx: Knex.Transaction) => verifyClaim(tx, true) }) : null;
}

/** Check after task binding and before subsequent host operation boundaries. */
export async function assertDurableIssueWorktreeAuthority(authority?: DurableIssueWorktreeAuthority): Promise<void> {
    if (authority && !await checkWorktreeOwnerAdmission(authority.database, authority.owner, authority.verifyAdmission)) {
        throw new Error('Issue worktree owner lost its durable execution claim; checkout retained');
    }
}
