import type { Knex } from 'knex';
import { assertStagedLocalStartOpen } from '../agents/runtime/stagedWorktreeLocalStop.js';
import type { IssueWorktreeAuthority } from '../git/repoManager.js';
import { beginDurableIssueWorktreeOwner, checkWorktreeOwnerAdmission } from '../git/worktreeAttemptAuthority.js';
import { snapshotDurableWorktreeClaim, type DurableIssueWorktreeAdmission } from './issueDispatchWorktreeClaimProof.js';
import type { DispatchProcessIdentity } from './issueDispatchProcessProof.js';
import type { DispatchOwnership } from './issueDispatchLedger.js';

export interface DurableIssueWorktreeAuthority extends IssueWorktreeAuthority {
    admission: DurableIssueWorktreeAdmission;
}

/** The ledger issues an opaque proof of its exact current ordinary child, never a caller callback. */
export async function enrollIssueWorktreeClaim(database: Knex, owner: DispatchOwnership,
    processIdentity: DispatchProcessIdentity | null): Promise<DurableIssueWorktreeAuthority | null> {
    if (!processIdentity) return null;
    const enrolled = await beginDurableIssueWorktreeOwner(database, snapshotDurableWorktreeClaim(owner, processIdentity));
    return enrolled ? Object.freeze({ database, owner: Object.freeze(enrolled.owner), admission: enrolled.admission }) : null;
}

/** Check after task binding and before subsequent host operation boundaries. */
export async function assertDurableIssueWorktreeAuthority(authority?: DurableIssueWorktreeAuthority): Promise<void> {
    if (authority) assertStagedLocalStartOpen();
    if (authority && !await checkWorktreeOwnerAdmission(authority.database, authority.owner, authority.admission)) {
        throw new Error('Issue worktree owner lost its durable execution claim; checkout retained');
    }
}
