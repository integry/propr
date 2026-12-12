import type { Knex } from 'knex';
import { type getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { githubDispatchIdentity } from '../services/issueDispatchIngress.js';
import { admittedSubmissionTriggers, submissionTriggerEvents, triggersAfterSubmissionTerminal } from '../services/taskSubmissionRetry.js';
import type { TaskSubmission } from '../services/taskSubmissionService.js';

class SubmissionRelabelChangedError extends Error {
    constructor() { super('Submission retry occurrence changed before admission'); this.name = 'SubmissionRelabelChangedError'; }
}

// Disk admission can refuse the parent, or every child after the matrix
// has committed, before a task exists. Only the exact settled generation and
// its refusal receipt can stand in for otherwise missing terminal task history.
async function tasklessRefusal(db: Knex, issueId: number, submission: TaskSubmission) {
    if (submission.state !== 'failed' || submission.dispatch_claim || submission.task_id || submission.latest_task_id
        || submission.issue_dispatch_id || !submission.issue_number) return null;
    const refusal = await db('issue_dispatch_attempts as attempt')
        .join('issue_dispatch as slot', function () {
            this.on('slot.issue', '=', 'attempt.issue').andOn('slot.generation', '=', 'attempt.generation');
        })
        .join('issue_dispatch_refusal_reports as report', 'report.dispatch_id', 'attempt.id')
        .where({ 'slot.issue': githubDispatchIdentity(issueId), 'report.issue_number': submission.issue_number })
        .whereRaw('lower(report.repository) = ?', [submission.repository.toLowerCase()])
        .whereNull('slot.dispatch_id').whereNotNull('attempt.settled_at').whereNull('attempt.started_at')
        .first<{ id: string; intent: string; settled_at: number }>('attempt.id', 'attempt.intent', 'attempt.settled_at');
    if (!refusal || !Number.isSafeInteger(refusal.settled_at)) return null;
    return JSON.parse(refusal.intent)?.occurrence?.submission?.id === submission.id ? refusal : null;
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
        const refusal = await tasklessRefusal(database, issueId, submission);
        if (!refusal) return null;
        const history = await submissionTriggerEvents(submission, async () => octokit, async () => triggers);
        if (String(triggersAfterSubmissionTerminal(submission, history, refusal.settled_at).at(-1)?.id) !== timelineEvent) return null;
        return {
            occurrence: { submission: { id: submission.id, retryOfRefusal: refusal.id } },
            async validate(trx: Knex.Transaction) {
                const current = await trx<TaskSubmission>('task_submissions').where({ id: submission.id }).first();
                const proof = current && await tasklessRefusal(trx, issueId, current);
                if (!current || current.retry_event_id !== submission.retry_event_id || current.dispatch_complete !== submission.dispatch_complete
                    || proof?.id !== refusal.id || proof.settled_at !== refusal.settled_at) throw new SubmissionRelabelChangedError();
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
