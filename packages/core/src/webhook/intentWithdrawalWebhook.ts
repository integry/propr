import type { Redis } from 'ioredis';
import { cancelWithdrawnIntent } from '../services/taskIntent.js';
import { loadPrimaryProcessingLabels } from '../config/configManager.js';
import { isIssuesEvent, isPullRequestEvent } from './webhookPayloadGuards.js';

export async function handleIntentWithdrawal(payload: unknown, eventType: string, deferGitHubCleanup: boolean, getRedis: () => Redis): Promise<void> {
    if (eventType === 'issues' && isIssuesEvent(payload) && !payload.issue.pull_request) {
        const removedLabel = payload.action === 'unlabeled' ? payload.label?.name : undefined;
        const triggerRemoved = removedLabel !== undefined && (await loadPrimaryProcessingLabels()).includes(removedLabel);
        if (payload.action === 'closed' || triggerRemoved) {
            const [repoOwner, repoName] = payload.repository.full_name.split('/');
            await cancelWithdrawnIntent({ repoOwner, repoName, number: payload.issue.number, kind: 'issue', triggeringLabel: removedLabel },
                payload.action === 'closed' ? 'cancelled_issue_closed' : 'cancelled_label_removed', getRedis(), { deferGitHubCleanup });
        }
    }
    if (eventType === 'pull_request' && isPullRequestEvent(payload) && payload.action === 'closed' && !payload.pull_request.merged) {
        const [repoOwner, repoName] = payload.repository.full_name.split('/');
        await cancelWithdrawnIntent({ repoOwner, repoName, number: payload.pull_request.number, kind: 'pr' }, 'cancelled_pr_closed', getRedis(), { deferGitHubCleanup });
    }
}
