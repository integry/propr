import { db } from '../db/connection.js';

const TABLE = 'clean_branch_update_dispatches';

export interface CleanBranchDispatchAttempt {
    attemptId: string; repository: string; prNumber: number; parent: string; base: string;
}

export async function recordCleanBranchDispatch(attempt: CleanBranchDispatchAttempt, database = db): Promise<void> {
    await database(TABLE).insert({
        attempt_id: attempt.attemptId, repository: attempt.repository.toLowerCase(),
        pr_number: attempt.prNumber, parent_sha: attempt.parent, base_sha: attempt.base,
    });
}

/** Remove only this attempt when we did not send, or GitHub definitively refused it. */
export async function discardCleanBranchDispatch(attemptId: string, database = db): Promise<void> {
    await database(TABLE).where({ attempt_id: attemptId }).delete();
}

/** The remote operation pins the parent, not the base. A changed base remains ambiguous. */
export async function wasCleanBranchUpdateDispatched(repository: string, prNumber: number, parent: string, database = db): Promise<boolean> {
    return Boolean(await database(TABLE).where({
        repository: repository.toLowerCase(), pr_number: prNumber, parent_sha: parent,
    }).first('attempt_id'));
}

/** A manual recovery must identify the precise attempt whose tree survived, not just another dispatch of the parent. */
export async function wasExactCleanBranchUpdateDispatched(attempt: CleanBranchDispatchAttempt, database = db): Promise<boolean> {
    return Boolean(await database(TABLE).where({
        attempt_id: attempt.attemptId, repository: attempt.repository.toLowerCase(), pr_number: attempt.prNumber,
        parent_sha: attempt.parent, base_sha: attempt.base,
    }).first('attempt_id'));
}
