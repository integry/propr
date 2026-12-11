import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { findIssueSubmission, githubDispatchIdentity, issueDispatchLedger, reserveIssueIngress } from '@propr/core';
import type { FollowupResult, IssueFollowupInput } from './taskIssueFollowup.js';

export async function reserveDurableIssueFollowup(
    database: Knex,
    { owner, repo, issueNumber, task, userId }: IssueFollowupInput,
    { issueId, trigger, body }: { issueId?: number; trigger: string; body: string },
): Promise<FollowupResult> {
    if (!issueId) return { status: 502, body: { error: 'GitHub did not return an issue ID' } };
    const ledger = issueDispatchLedger(database);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issueId));
    const data = { repoOwner: owner, repoName: repo, number: issueNumber, userId, triggeringLabel: trigger };
    const submission = await findIssueSubmission(data, database);
    if (submission && submission.latest_task_id !== task.task_id) {
        return { status: 409, body: { error: 'Retry the latest implementation attempt for this issue' } };
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([userId, body])).digest('hex');
    const accepted = await reserveIssueIngress(ledger, {
        issueId, observedGeneration,
        source: { kind: 'followup', sourceTask: task.task_id, fingerprint },
        data: {
            ...data, durableFollowup: { body }, retryRequesterId: userId,
            durableLabels: { add: [trigger], remove: [`${trigger}-processing`, `${trigger}-waiting`] },
        },
        ...(submission ? { occurrence: { submission: { id: submission.id, retryOfTask: task.task_id } } } : {}),
    });
    if (!('jobId' in accepted)) {
        return { status: 409, body: { error: 'Another implementation owns this issue. Refresh before retrying.' } };
    }
    return {
        status: 202,
        body: {
            success: true, posted: false, state: 'queued', sourceTaskId: task.task_id, intent: 'issue',
            issueNumber, jobId: accepted.jobId, message: `Retry queued on issue #${issueNumber}; the accepted worker will post the follow-up.`,
        },
    };
}
