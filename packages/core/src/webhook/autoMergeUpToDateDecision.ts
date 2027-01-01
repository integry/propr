import logger from '../utils/logger.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { getUltrafixStateRedis } from './checkRunHelpers.js';
import { recordAutoMergeDecisionEvent } from '../services/autoMergeGate.js';
import { describeAutoMergeDecision, type AutoMergeDecision, type AutoMergeUpToDateReason } from '../workflow/autoMergePolicy.js';
import type { UpToDateDependencies, UpToDateTarget } from './autoMergeUpToDate.js';
import type { UpToDateRedis } from './autoMergeUpToDateRetry.js';

const LAST_DECISION_TTL_SECONDS = 24 * 60 * 60;

interface DecisionOptions {
    action: 'branch_updated' | 'waiting';
    detail?: string;
    baseSha?: string;
    comment?: boolean;
}

/**
 * Record a `require_up_to_date` decision with the auto-merge decision event.
 * The check-run and sweep paths re-evaluate a waiting PR often, so a decision
 * repeated for the same head and base is recorded (and commented) only once.
 */
export async function recordDecision(
    target: Omit<UpToDateTarget, 'baseRef'> & { baseRef?: string },
    reason: AutoMergeUpToDateReason,
    options: DecisionOptions,
    deps: UpToDateDependencies,
): Promise<void> {
    const { owner, repo, prNumber, headSha } = target;
    const log = target.log ?? logger;
    const redis = deps.redis ?? (getUltrafixStateRedis() as unknown as UpToDateRedis);
    const lastKey = `auto-merge:up-to-date:last:${`${owner}/${repo}`.toLowerCase()}#${prNumber}`;
    const fingerprint = `${reason}:${headSha}:${options.baseSha ?? ''}:${options.detail ?? ''}`;
    if (await redis.get(lastKey) === fingerprint) return;
    await redis.set(lastKey, fingerprint, 'EX', LAST_DECISION_TTL_SECONDS);
    const decision: AutoMergeDecision = { arm: false, reason, opportunity: 'check_merge', ...(options.detail ? { detail: options.detail } : {}) };
    log.info({ owner, repo, prNumber, headSha, reason, detail: options.detail }, 'Auto-merge up-to-date decision');
    await (deps.recordDecision ?? recordAutoMergeDecisionEvent)({
        repository: `${owner}/${repo}`, prNumber, opportunity: 'check_merge', decision, action: options.action,
        headSha, ...(target.baseRef ? { baseRef: target.baseRef } : {}), ...(options.baseSha ? { baseSha: options.baseSha } : {}),
    }, {}, log);
    if (!options.comment) return;
    const body = describeAutoMergeDecision(decision)
        .replace('**Auto-merge not armed**', '**Auto-merge waiting**')
        .replace(/The `auto-merge` label stays in place.*$/,
            `\`auto_merge.require_up_to_date\` is enabled, so ProPR merges only a head that contains the latest \`${target.baseRef ?? 'base'}\` commit. `
            + 'Resolve the conflicts (or enable automatic merge-conflict resolution); auto-merge continues once CI passes on the updated head.');
    try {
        await (deps.octokit ?? await getAuthenticatedOctokit()).request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: prNumber, body });
    } catch (error) {
        log.warn({ owner, repo, prNumber, error: (error as Error).message }, 'Failed to post auto-merge waiting comment');
    }
}
