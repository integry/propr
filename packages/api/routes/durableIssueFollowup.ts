import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { findIssueSubmission, githubDispatchIdentity, issueDispatchLedger, parseSlashCommand, readIssueDispatchMode, reserveIssueIngress } from '@propr/core';
import { followupLabelNames, type FollowupResult, type IssueFollowupInput, type IssueData } from './taskIssueFollowup.js';

export async function admitDurableFollowup(db: Knex, input: Omit<IssueFollowupInput, 'redis'>, deps: {
    readIssue: () => Promise<IssueData>; getTrigger: (labels: string[]) => Promise<string | undefined>;
}): Promise<FollowupResult | null> {
    const mode = await readIssueDispatchMode(db);
    if (mode === 'legacy') return null;
    if (mode === 'transition') return { status: 503, body: { error: 'Issue dispatch is paused for cutover' } };
    if (parseSlashCommand(input.body)) return { status: 400, body: { error: 'Pull request commands need a pull request. Send a plain request to retry this issue.' } };
    const issue = await deps.readIssue();
    if (issue.pull_request) return { status: 409, body: { error: `#${input.issueNumber} is a pull request, not the task’s issue.` } };
    const labels = followupLabelNames(issue);
    return reserveDurableIssueFollowup(db, input, {
        issueId: issue.id, open: issue.state === 'open', labels, body: input.body.trim(), getTrigger: () => deps.getTrigger(labels),
    });
}

class IneligibleFollowup extends Error {}

export async function reserveDurableIssueFollowup(
    database: Knex,
    { owner, repo, issueNumber, task, userId }: Omit<IssueFollowupInput, 'redis'>,
    { issueId, labels, open, getTrigger, body }: {
        issueId?: number; labels: string[]; open: boolean; getTrigger: () => Promise<string | undefined>; body: string;
    },
): Promise<FollowupResult> {
    if (!issueId) return { status: 502, body: { error: 'GitHub did not return an issue ID' } };
    const ledger = issueDispatchLedger(database);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issueId));
    const trigger = await getTrigger();
    const data = { repoOwner: owner, repoName: repo, number: issueNumber, userId, triggeringLabel: trigger };
    const submission = await findIssueSubmission(data, database);
    const fingerprint = createHash('sha256').update(JSON.stringify([userId, body])).digest('hex');
    const accepted = await reserveIssueIngress(ledger, {
        issueId, observedGeneration,
        source: { kind: 'followup', sourceTask: task.task_id, fingerprint },
        data: {
            ...data, durableRouteLabels: labels, durableFollowup: { body }, retryRequesterId: userId,
            ...(trigger ? { durableLabels: { add: [trigger], remove: [`${trigger}-processing`, `${trigger}-waiting`] } } : {}),
        },
        // For a fresh admission only. A replay returns its original receipt even
        // after the retry has created its own task, or the issue has since closed.
        validate: async trx => {
            if (!open || !trigger || labels.some(label => label === `${trigger}-done` || label === `${trigger}-cancelled`)) {
                throw new IneligibleFollowup('The issue is closed, done, cancelled, or has no configured trigger');
            }
            const latest = await trx('tasks').whereRaw('lower(repository) = ?', [`${owner}/${repo}`.toLowerCase()])
                .where({ issue_number: issueNumber, task_type: 'issue' }).orderBy('created_at', 'desc').orderByRaw('rowid desc').first('task_id', 'pr_number');
            const history = await trx('task_history').where({ task_id: task.task_id }).orderBy('history_id', 'desc').first('state');
            if (latest?.task_id !== task.task_id || latest.pr_number != null || history?.state !== 'failed') {
                throw new IneligibleFollowup('Retry the latest failed issue-only implementation for this issue');
            }
            const current = await findIssueSubmission(data, trx);
            if (current?.id !== submission?.id || (current && (current.latest_task_id !== task.task_id
                || !['queued', 'failed'].includes(current.state) || current.dispatch_claim || current.issue_dispatch_id))) {
                throw new IneligibleFollowup('The submission no longer belongs to this failed implementation');
            }
        },
        ...(submission ? { occurrence: { submission: { id: submission.id, retryOfTask: task.task_id } } } : {}),
    }).catch((error: unknown) => {
        if (error instanceof IneligibleFollowup) return { refusal: error.message };
        throw error;
    });
    if ('refusal' in accepted) return { status: 409, body: { error: accepted.refusal } };
    if (!('jobId' in accepted)) {
        return { status: 409, body: { error: 'Another implementation owns this issue. Refresh before retrying.' } };
    }
    return {
        status: 202,
        body: {
            success: true, posted: false, state: 'queued', sourceTaskId: task.task_id, intent: 'issue',
            issueNumber, dispatchId: accepted.identity.dispatch_id, jobId: accepted.jobId, message: `Retry queued on issue #${issueNumber}; the accepted worker will post the follow-up.`,
        },
    };
}
