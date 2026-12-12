import { optionalUltrafixRoles } from '@propr/shared';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
// Core is loaded lazily: this module is wired in through `createUltrafixDeps`, which every
// process that runs loops imports early.
import type { DeliveryDisposition, EpicPRUltrafixOutcome, EpicPRUltrafixRequest } from '@propr/core';
import { epicPRUltrafixCommandKey, epicPRUltrafixMarker } from '@propr/shared';
import { loadState } from './ultrafixOrchestrationService.js';

export { epicPRUltrafixMarker };

/** The line under the posted `/ultrafix` command. */
export const EPIC_PR_ULTRAFIX_REASON = "Triggered automatically by the plan's finalization policy.";

/** How long a start holds its claim; the dispatched record is the durable evidence afterwards. */
const START_CLAIM_TTL_SECONDS = 10 * 60;

interface PullRequestComment {
    id?: number;
    body?: string | null;
    user?: { type?: string; login?: string } | null;
}

interface EpicPRUltrafixDeps {
    redis: Pick<Redis, 'set' | 'del' | 'get'>;
    listComments: (owner: string, repo: string, prNumber: number) => Promise<PullRequestComment[]>;
    /** Posts the command, then starts the loop from it unless `canDispatch` reports lost authority. */
    trigger: (options: {
        owner: string; repo: string; prNumber: number; goal: number | null; maxCycles: number | null;
        correlatedLogger: Logger; reason: string; marker: string; canDispatch?: () => Promise<boolean>;
    }) => Promise<{ commentId: number; dispatched: true; disposition: DeliveryDisposition }
        | { commentId: number; dispatched: false }>;
    /** Starts the loop from the already posted command comment (body without the marker). */
    dispatch: (options: {
        owner: string; repo: string; prNumber: number; commentId: number; body: string; botLogin?: string | null;
    }) => Promise<DeliveryDisposition>;
    log: Logger;
}

async function listPullRequestComments(owner: string, repo: string, prNumber: number): Promise<PullRequestComment[]> {
    const { getAuthenticatedOctokit } = await import('@propr/core');
    const octokit = await getAuthenticatedOctokit();
    return await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { owner, repo, issue_number: prNumber, per_page: 100 }) as PullRequestComment[];
}

/**
 * Durable record that the posted command reached the comment handler, so a loop was started from
 * it. The posted marker alone only proves the command was requested: a process that stopped
 * between posting it and dispatching it left no loop behind.
 */
export function epicPRUltrafixDispatchedKey(owner: string, repo: string, prNumber: number, draftId: string): string {
    return `epic-pr-ultrafix:dispatched:${owner}/${repo}#${prNumber}:${draftId}`;
}

/**
 * A duplicate delivery only means another delivery of the same comment (an earlier attempt's dispatch
 * still in flight, say; the comment's webhook is left to finalization) holds or held the comment's
 * processing claim. That delivery may still fail before starting the loop and release its claim, so
 * only loop state started from this comment confirms the start.
 */
function isDuplicateDelivery(disposition: DeliveryDisposition | undefined): boolean {
    return disposition?.status === 'ignored' && disposition.reason === 'duplicate_delivery';
}

/**
 * The comment handler refused the command (an ignore keyword, a filtered author, the assignment
 * gate, paused intake, ...): no loop started from it, and dispatching the same comment again is
 * refused the same way, so the start is reported as failed rather than recorded or kept owed.
 */
export class EpicPRUltrafixRefusedError extends Error {
    constructor(readonly commentId: number, readonly disposition: DeliveryDisposition) {
        super(`The comment handler did not start Ultrafix from the epic PR command (comment ${commentId}): `
            + `${disposition.status}${disposition.reason ? ` (${disposition.reason})` : ''}`);
        this.name = 'EpicPRUltrafixRefusedError';
    }
}

/** The command as posted, without the hidden marker, so the marker never becomes loop instructions. */
function commandBody(body: string, marker: string): string {
    return body.replace(marker, '').trimEnd();
}

/** Fills in the production dependencies a caller (or test) did not supply. */
async function resolveDeps(draftId: string, deps: Partial<EpicPRUltrafixDeps>): Promise<EpicPRUltrafixDeps> {
    const log = deps.log
        ?? ((await import('@propr/core')).logger.withCorrelation(`epic-ultrafix-${draftId}`) as unknown as Logger);
    const redis = deps.redis ?? (await import('./issueJob/config.js')).redisClient;
    const listComments = deps.listComments ?? listPullRequestComments;
    const helpers = deps.trigger && deps.dispatch ? null : await import('./issueJobPostProcessingHelpers.js');
    const trigger = deps.trigger ?? helpers!.triggerSystemUltrafix;
    const dispatch = deps.dispatch ?? helpers!.dispatchSystemUltrafixComment;
    return { log, redis, listComments, trigger, dispatch };
}

/**
 * Starts Ultrafix on a completed epic's PR with the same system `/ultrafix` command an
 * implementation PR gets. Runs at most once per plan and epic PR: an active loop, a command
 * already posted and dispatched, or a concurrent start leaves it alone (the concurrent start
 * returns `pending`, keeping it owed). A finalizer that lost authority during the comment lookup, or
 * while the command was being posted, releases its claim and returns `deferred`: a posted command
 * stays on the PR and is dispatched from that comment once finalization runs again. The command is
 * registered before it is posted, so comment intake never starts the loop from its webhook: only
 * this function's dispatches, while finalization holds the plan's authority, do. A command that was
 * posted (found by its hidden marker) but never dispatched is dispatched from that comment,
 * without posting a second one. A dispatch the comment handler ignored as a duplicate delivery is
 * confirmed only by loop state started from that comment; otherwise it returns `pending`, keeping
 * the start owed, since the other delivery may still fail before it starts the loop. A command the
 * comment handler refused (an ignore keyword, say) records nothing and throws
 * {@link EpicPRUltrafixRefusedError}, so finalization reports the start as failed.
 */
export async function startEpicPRUltrafix(
    request: EpicPRUltrafixRequest,
    deps: Partial<EpicPRUltrafixDeps> = {},
): Promise<EpicPRUltrafixOutcome> {
    const { owner, repo, prNumber, draftId, goal, maxCycles } = request;
    const { log, redis, listComments, trigger, dispatch } = await resolveDeps(draftId, deps);

    const state = await loadState(redis as Redis, owner, repo, prNumber);
    if (state?.active && state.completionStatus === null) {
        log.info({ owner, repo, prNumber, draftId }, 'An Ultrafix loop is already active on the epic PR; not starting another');
        return 'loop_active';
    }

    const dispatchedKey = epicPRUltrafixDispatchedKey(owner, repo, prNumber, draftId);
    if (await redis.get(dispatchedKey)) {
        log.info({ owner, repo, prNumber, draftId }, 'Ultrafix was already started on the epic PR');
        return 'already_requested';
    }
    const recordDispatched = async (commentId: number) => {
        // No expiry: this is what keeps a finished loop from being started again.
        await redis.set(dispatchedKey, String(commentId));
    };

    const marker = epicPRUltrafixMarker(draftId, prNumber);
    const claimKey = `epic-pr-ultrafix:${owner}/${repo}#${prNumber}:${draftId}`;
    if (await redis.set(claimKey, String(Date.now()), 'EX', START_CLAIM_TTL_SECONDS, 'NX') !== 'OK') {
        // Another attempt holds the claim but has not confirmed a dispatch (it may still stop before
        // posting): the start stays owed until a dispatch is recorded or the claim expires.
        log.info({ owner, repo, prNumber, draftId }, 'Ultrafix start on the epic PR is claimed by another attempt');
        return 'pending';
    }
    // Releases the claim without recording a dispatch, so the start stays owed.
    const defer = async (commentId?: number): Promise<EpicPRUltrafixOutcome> => {
        await redis.del(claimKey).catch(() => undefined);
        log.info({ owner, repo, prNumber, draftId, commentId }, 'Epic finalization lost authority; Ultrafix start on the epic PR deferred');
        return 'deferred';
    };
    // The lookup is awaited: the plan may have been paused, or the finalizer replaced, meanwhile.
    const deferred = async (): Promise<EpicPRUltrafixOutcome | null> => {
        if (!request.canStart || await request.canStart()) return null;
        return await defer();
    };
    // Records the dispatch only once it is confirmed to have started the loop: an accepted command
    // started it (the handler throws otherwise), and any other disposition only counts when loop
    // state started from this comment (another delivery of it, such as an earlier attempt's dispatch, started it).
    const confirmDispatched = async (commentId: number, disposition: DeliveryDisposition): Promise<EpicPRUltrafixOutcome> => {
        if (disposition?.status !== 'accepted') {
            const current = await loadState(redis as Redis, owner, repo, prNumber);
            if (current?.sourceCommentId !== commentId) {
                if (!isDuplicateDelivery(disposition)) {
                    // Refused: nothing is recorded, and the error (the claim is released by the
                    // caller's catch) reports the start as failed.
                    throw new EpicPRUltrafixRefusedError(commentId, disposition);
                }
                // Another delivery of the command holds its processing claim but has not started a
                // loop from it (and may still fail): nothing is recorded, and the start stays owed.
                await redis.del(claimKey).catch(() => undefined);
                log.info({ owner, repo, prNumber, draftId, commentId },
                    'Another delivery of the epic PR Ultrafix command is in flight without a started loop; start stays owed');
                return 'pending';
            }
        }
        await recordDispatched(commentId);
        return 'started';
    };
    try {
        const comments = await listComments(owner, repo, prNumber);
        const requested = comments.find(comment => comment.user?.type === 'Bot' && comment.body?.includes(marker));
        if (requested) {
            if (typeof requested.id !== 'number') {
                log.info({ owner, repo, prNumber, draftId }, 'Ultrafix was already requested on the epic PR');
                return 'already_requested';
            }
            // The loop recorded the command it started from: the dispatch happened, only its record was lost.
            if (state?.sourceCommentId === requested.id) {
                await recordDispatched(requested.id);
                log.info({ owner, repo, prNumber, draftId }, 'Ultrafix was already started on the epic PR');
                return 'already_requested';
            }
            // Posted but never dispatched (the process stopped in between): start the loop from that
            // comment. The comment handler ignores it if the comment was already processed.
            const lostAuthority = await deferred();
            if (lostAuthority) return lostAuthority;
            log.warn({ owner, repo, prNumber, draftId, commentId: requested.id },
                'Ultrafix was requested on the epic PR but not started; starting it from the posted command');
            const disposition = await dispatch({ owner, repo, prNumber, commentId: requested.id,
                body: commandBody(requested.body ?? '', marker), botLogin: requested.user?.login });
            return await confirmDispatched(requested.id, disposition);
        }
        const lostAuthority = await deferred();
        if (lostAuthority) return lostAuthority;
        // Registered before posting, since GitHub can deliver the comment's webhook before the post
        // returns: comment intake then leaves the command to this dispatch (and, after a pause, to the
        // recovery dispatch from the posted comment), which only runs while finalization holds the plan's authority.
        await redis.set(epicPRUltrafixCommandKey(owner, repo, prNumber, draftId), String(Date.now()));
        // The post is awaited too, so authority is rechecked again before the loop is started from it.
        const posted = await trigger({ ...optionalUltrafixRoles(request), owner, repo, prNumber, goal, maxCycles, correlatedLogger: log,
            reason: EPIC_PR_ULTRAFIX_REASON, marker, canDispatch: request.canStart });
        // Lost meanwhile: the posted command (found by its marker) is dispatched on recovery.
        if (!posted.dispatched) return await defer(posted.commentId);
        return await confirmDispatched(posted.commentId, posted.disposition);
    } catch (error) {
        // Nothing durable was recorded as started: release the claim so a later run can retry,
        // dispatching from the posted command if it was posted.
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
