import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
// Core is loaded lazily: this module is wired in through `createUltrafixDeps`, which every
// process that runs loops imports early.
import type { EpicPRUltrafixOutcome, EpicPRUltrafixRequest } from '@propr/core';
import { loadState } from './ultrafixOrchestrationService.js';

/** The line under the posted `/ultrafix` command. */
export const EPIC_PR_ULTRAFIX_REASON = "Triggered automatically by the plan's finalization policy.";

/** How long a start holds its claim; the posted marker is the durable record afterwards. */
const START_CLAIM_TTL_SECONDS = 10 * 60;

/** Hidden marker in the posted command: one per plan and epic PR. */
export function epicPRUltrafixMarker(draftId: string, prNumber: number): string {
    return `<!-- propr:epic-ultrafix draft="${draftId.replace(/[^A-Za-z0-9_.:-]/g, '')}" pr=${prNumber} -->`;
}

interface PullRequestComment {
    body?: string | null;
    user?: { type?: string } | null;
}

interface EpicPRUltrafixDeps {
    redis: Pick<Redis, 'set' | 'del' | 'get'>;
    listComments: (owner: string, repo: string, prNumber: number) => Promise<PullRequestComment[]>;
    trigger: (options: {
        owner: string; repo: string; prNumber: number; goal: number | null; maxCycles: number | null;
        correlatedLogger: Logger; reason: string; marker: string;
    }) => Promise<void>;
    log: Logger;
}

async function listPullRequestComments(owner: string, repo: string, prNumber: number): Promise<PullRequestComment[]> {
    const { getAuthenticatedOctokit } = await import('@propr/core');
    const octokit = await getAuthenticatedOctokit();
    return await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { owner, repo, issue_number: prNumber, per_page: 100 }) as PullRequestComment[];
}

/**
 * Starts Ultrafix on a completed epic's PR with the same system `/ultrafix` command an
 * implementation PR gets. Runs at most once per plan and epic PR: an active loop, a command
 * already posted (found by its hidden marker), or a concurrent start leaves it alone.
 */
export async function startEpicPRUltrafix(
    request: EpicPRUltrafixRequest,
    deps: Partial<EpicPRUltrafixDeps> = {},
): Promise<EpicPRUltrafixOutcome> {
    const { owner, repo, prNumber, draftId, goal, maxCycles } = request;
    const log = deps.log
        ?? ((await import('@propr/core')).logger.withCorrelation(`epic-ultrafix-${draftId}`) as unknown as Logger);
    const redis = deps.redis ?? (await import('./issueJob/config.js')).redisClient;
    const listComments = deps.listComments ?? listPullRequestComments;
    const trigger = deps.trigger
        ?? (await import('./issueJobPostProcessingHelpers.js')).triggerSystemUltrafix;

    const state = await loadState(redis as Redis, owner, repo, prNumber);
    if (state?.active && state.completionStatus === null) {
        log.info({ owner, repo, prNumber, draftId }, 'An Ultrafix loop is already active on the epic PR; not starting another');
        return 'loop_active';
    }

    const marker = epicPRUltrafixMarker(draftId, prNumber);
    const claimKey = `epic-pr-ultrafix:${owner}/${repo}#${prNumber}:${draftId}`;
    if (await redis.set(claimKey, String(Date.now()), 'EX', START_CLAIM_TTL_SECONDS, 'NX') !== 'OK') {
        log.info({ owner, repo, prNumber, draftId }, 'Ultrafix start on the epic PR is already claimed');
        return 'already_requested';
    }
    try {
        const comments = await listComments(owner, repo, prNumber);
        if (comments.some(comment => comment.user?.type === 'Bot' && comment.body?.includes(marker))) {
            log.info({ owner, repo, prNumber, draftId }, 'Ultrafix was already requested on the epic PR');
            return 'already_requested';
        }
        await trigger({ owner, repo, prNumber, goal, maxCycles, correlatedLogger: log,
            reason: EPIC_PR_ULTRAFIX_REASON, marker });
        return 'started';
    } catch (error) {
        // Nothing durable was recorded: release the claim so a later finalization can retry.
        await redis.del(claimKey).catch(() => undefined);
        throw error;
    }
}

/** Registers the epic PR Ultrafix trigger with core, for every process that runs epic finalization. */
export function installEpicPRUltrafixTrigger(): void {
    void import('@propr/core').then(core => {
        // A narrowed core (as in some tests) has no trigger registry.
        if (typeof core.setEpicPRUltrafixTrigger === 'function') core.setEpicPRUltrafixTrigger(request => startEpicPRUltrafix(request));
    }).catch(() => undefined);
}
