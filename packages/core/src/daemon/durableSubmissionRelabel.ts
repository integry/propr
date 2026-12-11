import type { Knex } from 'knex';
import { type getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { admittedSubmissionTriggers, submissionTriggerEvents } from '../services/taskSubmissionRetry.js';
import type { TaskSubmission } from '../services/taskSubmissionService.js';

class SubmissionRelabelChangedError extends Error {
    constructor() { super('Submission retry occurrence changed before admission'); this.name = 'SubmissionRelabelChangedError'; }
}

/** Manual relabels have a separate, human trigger receipt. Re-read the
 * admission against that exact predecessor inside the writer transaction. */
export async function prepareDurableSubmissionRelabel(
    database: Knex, submission: TaskSubmission, { timelineEvent, triggers, octokit }: {
        timelineEvent: string; triggers: string[]; octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    },
) {
    const predecessor = submission.latest_task_id;
    if (!submission.dispatch_complete || submission.issue_dispatch_id || !predecessor) return null;
    const history = await submissionTriggerEvents(submission, async () => octokit, async () => triggers);
    if (String((await admittedSubmissionTriggers(submission, history, database)).at(-1)?.id) !== timelineEvent) return null;

    return {
        occurrence: { submission: { id: submission.id, retryOfTask: predecessor } },
        async validate(trx: Knex.Transaction) {
            const current = await trx<TaskSubmission>('task_submissions').where({
                id: submission.id, dispatch_complete: true, latest_task_id: predecessor, issue_dispatch_id: null,
            }).first();
            if (!current || current.retry_event_id !== submission.retry_event_id
                || String((await admittedSubmissionTriggers(current, history, trx)).at(-1)?.id) !== timelineEvent) {
                throw new SubmissionRelabelChangedError();
            }
        },
    };
}
