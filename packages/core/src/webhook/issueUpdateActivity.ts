import type { IssueCommentEvent, IssuesEvent } from '@octokit/webhooks-types';
import { db } from '../db/connection.js';
import type { IssueJobData } from '../queue/taskQueue.types.js';
import { githubDispatchIdentity } from '../services/issueDispatchIngress.js';

/**
 * An accepted durable renewal may still show the previous done/cancelled
 * marker until its parent projects the removal. Only journal updates for the
 * exact active receipt that owns those markers. This cannot start work or
 * restore labels; the worker independently verifies the timeline before both.
 */
export async function activeIssueForUpdates({ issue, repository }: IssueCommentEvent | IssuesEvent, triggers: string[], time: number,
    pendingHandoff: () => Promise<boolean>): Promise<boolean> {
    const labels = (issue.labels ?? []).map(label => label.name);
    const present = triggers.filter(label => labels.includes(label));
    if (present.some(label => !labels.includes(`${label}-done`) && !labels.includes(`${label}-cancelled`))) return true;
    // A retained drain may bridge completion, not a removed or cancelled trigger.
    if (await hasCompletionHandoff(triggers, labels, pendingHandoff)) return true;
    if (!Number.isSafeInteger(issue.id) || issue.id < 1) return false;

    const row = await currentRenewal(issue.id);
    if (!row) return false;
    const data = JSON.parse(row.payload) as IssueJobData;
    if (data.number !== issue.number || data.repoOwner.toLowerCase() !== repository.owner.login.toLowerCase()
        || data.repoName.toLowerCase() !== repository.name.toLowerCase() || !data.triggeringLabel
        || data.pollingOnly || data.issueUpdatesSince === undefined || time < Math.floor(data.issueUpdatesSince / 1000) * 1000) return false;
    // A durable comment command owns its trigger label but projects it only
    // when its parent runs; until then its unsettled reservation is the evidence.
    if (!present.length) return data.pollingOnly === false && row.request_key.startsWith('plugin:comment:') && !!data.pluginCommand;
    if (!data.durableTriggerEventId || row.request_key !== `github-label:${data.durableTriggerEventId}` || !present.includes(data.triggeringLabel)) return false;
    return ownsReportedMarkers(data, labels);
}

async function hasCompletionHandoff(triggers: string[], labels: (string | undefined)[], pendingHandoff: () => Promise<boolean>) {
    return triggers.some(label => labels.includes(`${label}-done`) && !labels.includes(`${label}-cancelled`)) && await pendingHandoff();
}

function ownsReportedMarkers(data: IssueJobData, labels: (string | undefined)[]): boolean {
    const owned = data.durableLabels?.remove ?? [];
    const markers = data.durableTriggerExclusions?.filter(label => labels.includes(label)) ?? [];
    return markers.length > 0 && markers.every(label => owned.includes(label));
}

// A delivery may arrive after the parent has projected the labels and handed
// off to the matrix. At least one job in that exact generation must be live.
async function currentRenewal(issueId: number) {
    return db('issue_dispatch as slot')
        .join('issue_dispatch_attempts as attempt', 'attempt.id', 'slot.dispatch_id')
        .join('issue_dispatch_jobs as parent', 'parent.dispatch_id', 'slot.dispatch_id')
        .join('issue_dispatch_jobs as active', 'active.dispatch_id', 'slot.dispatch_id')
        .where({ 'slot.issue': githubDispatchIdentity(issueId), 'parent.kind': 'parent' })
        .whereRaw('attempt.issue = slot.issue and attempt.generation = slot.generation')
        .whereNull('attempt.settled_at').whereIn('active.state', ['pending', 'running'])
        .first<{ payload: string; request_key: string }>('parent.payload', 'attempt.request_key');
}
