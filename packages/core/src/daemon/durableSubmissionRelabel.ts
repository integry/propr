import type { Knex } from 'knex';
import { type getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { githubDispatchIdentity } from '../services/issueDispatchIngress.js';
import { admittedSubmissionTriggers, submissionTriggerEvents, triggersAfterSubmissionTerminal } from '../services/taskSubmissionRetry.js';
import { tasklessSubmissionTerminal } from '../services/tasklessSubmissionTerminal.js';
import type { TaskSubmission } from '../services/taskSubmissionService.js';

class SubmissionRelabelChangedError extends Error {
    constructor() { super('Submission retry occurrence changed before admission'); this.name = 'SubmissionRelabelChangedError'; }
}

async function tasklessTerminal(db: Knex, issueId: number, submission: TaskSubmission) {
    if (submission.state !== 'failed' || submission.dispatch_claim || submission.task_id || submission.latest_task_id
        || submission.issue_dispatch_id || !submission.issue_number) return null;
    return tasklessSubmissionTerminal(db, githubDispatchIdentity(issueId), {
        repository: submission.repository, issueNumber: submission.issue_number, submission: { id: submission.id },
    });
}

/** Manual relabels have a separate, human trigger receipt. Re-read the
 * admission against that exact predecessor inside the writer transaction. */
export async function prepareDurableSubmissionRelabel(
    database: Knex, submission: TaskSubmission, { issueId, timelineEvent, triggers, octokit }: {
        issueId: number; timelineEvent: string; triggers: string[]; octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    },
) {
    const predecessor = submission.latest_task_id;
    if (submission.issue_dispatch_id) return null;
    if (!predecessor) {
        const prior = await tasklessTerminal(database, issueId, submission);
        if (!prior) return null;
        const history = await submissionTriggerEvents(submission, async () => octokit, async () => triggers, [prior.trigger]);
        // A parent can be withdrawn before it commits retry_event_id. Its
        // accepted request is still consumed and must precede the new label.
        if (prior.trigger && !history.slice(0, -1).some(event => String(event.id) === prior.trigger)) return null;
        if (String(triggersAfterSubmissionTerminal(submission, history, prior.settledAt).at(-1)?.id) !== timelineEvent) return null;
        return {
            occurrence: { submission: { id: submission.id, retryOfDispatch: prior } },
            async validate(trx: Knex.Transaction) {
                const current = await trx<TaskSubmission>('task_submissions').where({ id: submission.id }).first();
                if (!current || current.retry_event_id !== submission.retry_event_id || current.dispatch_complete !== submission.dispatch_complete) throw new SubmissionRelabelChangedError();
            },
        };
    }
    if (!submission.dispatch_complete) return null;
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
