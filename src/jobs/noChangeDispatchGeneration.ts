import type { Knex } from 'knex';

interface Coordinates { repoOwner: string; repoName: string; number: number }

/** A settled generation can still owe publication. Once a newer reservation
 * is accepted, the old one may neither publish "done" nor release its labels. */
export async function currentNoChangeDispatch(issue: Coordinates, dispatchId: string, database?: Knex): Promise<boolean> {
    const db = database ?? (await import('@propr/core')).db;
    const attempt = await db('issue_dispatch_attempts as attempt')
        .join('issue_dispatch as slot', function () {
            this.on('attempt.issue', '=', 'slot.issue').andOn('attempt.generation', '=', 'slot.generation');
        }).where('attempt.id', dispatchId).select('attempt.intent').first();
    const occurrence = attempt && JSON.parse(attempt.intent)?.occurrence;
    return occurrence?.repository?.toLowerCase() === `${issue.repoOwner}/${issue.repoName}`.toLowerCase()
        && occurrence?.issueNumber === issue.number;
}
