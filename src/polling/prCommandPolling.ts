import { parseCommandLine, prCommandAttemptName } from '@propr/shared';
import { logger, processCommentEvent, type AgentIntakeBlocker, type CommentEventConfig, type CommentPayload } from '@propr/core';
import type { Redis } from 'ioredis';

/**
 * Older releases polled the entire PR history as prose. Never replay a historical
 * /merge, /switch, etc. as a newly enabled operation after an upgrade. Retain the
 * first poll boundary for each repository across restarts so commands posted
 * while offline survive, without inheriting history from before a hot-add.
 */
export async function pollingCommandsSince(redis: Redis, repository: string): Promise<number> {
    const startedAt = Date.now();
    const key = `pr-command-polling:since:${repository.toLowerCase()}`;
    const existing = await redis.get(key);
    if (existing === null) await redis.set(key, String(startedAt), 'NX');
    const raw = existing ?? await redis.get(key);
    if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('Missing PR command polling start boundary');
    return Number(raw);
}

export function isCommandCandidate(body: string | null): boolean {
    return prCommandAttemptName(body) !== undefined;
}

interface ListedComment {
    id: number; body: string | null; user: { id: number; login: string; type?: string };
    created_at: string; updated_at?: string; pull_request_review_id?: number;
    path?: string; line?: number; diff_hunk?: string;
}

/** Polling only supplies the GitHub facts; the webhook entry point owns every command decision. */
async function dispatchPolledCommand(
    context: { owner: string; repo: string; correlationId: string },
    pr: { number: number; labels: { name: string }[]; head: { ref: string } },
    comment: ListedComment, options: { config: CommentEventConfig; onDeferred: () => void },
): Promise<void> {
    // REST has the original author and the current body, but not who edited
    // it. Never authorize changed instructions as if their creator wrote them.
    if (comment.updated_at && comment.updated_at !== comment.created_at) return;
    if (!comment.updated_at && parseCommandLine(comment.body)?.name === 'preview') return;
    const { owner, repo, correlationId } = context;
    const { config, onDeferred } = options;
    const review = comment.pull_request_review_id !== undefined;
    const payload = {
        action: 'created',
        repository: { name: repo, full_name: `${owner}/${repo}`, owner: { login: owner } },
        sender: comment.user,
        comment: { ...comment, body: comment.body ?? '', updated_at: comment.updated_at ?? comment.created_at },
        ...(review ? { pull_request: pr } : { issue: { number: pr.number, pull_request: {} } }),
    } as CommentPayload;
    const readiness: { blocker?: AgentIntakeBlocker | null } = {};
    const result = await processCommentEvent(payload, review ? 'pull_request_review_comment' : 'issue_comment', correlationId, {
        ...config,
        readIntakeBlocker: async () => {
            readiness.blocker = await config.readIntakeBlocker?.() ?? null;
            return readiness.blocker;
        },
    });
    if (result?.status === 'blocked' || (readiness.blocker && result?.reason === readiness.blocker)) onDeferred();
}

export function hasReceipt(commentsByTime: ListedComment[], comment: ListedComment, botUsername: string): boolean {
    // A receipt on the issue conversation is durable across restarts and
    // cache expiry. GitHub timestamps have second precision; an inline
    // request and its acknowledgement may sort in either order on a tie.
    const checkmark = new RegExp(`(?<!\\d)${comment.id}✓`);
    return commentsByTime.some(receipt =>
        !receipt.pull_request_review_id && receipt !== comment && receipt.created_at >= comment.created_at
        && receipt.user.login.toLowerCase() === botUsername.toLowerCase() && checkmark.test(receipt.body ?? '')
    );
}

/** Control comments never enter the ordinary prose batch, even when skipped or deferred. */
export async function interceptPolledCommand(comment: ListedComment, options: {
    pr: Parameters<typeof dispatchPolledCommand>[1];
    commentsByTime: ListedComment[];
    commentContext: Parameters<typeof dispatchPolledCommand>[0] & { botUsername: string; isForeignOrigin?: (commentId: number) => Promise<boolean> };
    config: CommentEventConfig & { commandsSince: number };
    onDeferred: () => void;
}): Promise<boolean> {
    if (comment.body?.trim() === '<!-- propr-parent-execution-pending -->') return true;
    if (!isCommandCandidate(comment.body)) return false;
    const { commentContext, config, pr, commentsByTime, onDeferred } = options;
    if (Date.parse(comment.created_at) >= config.commandsSince && !hasReceipt(commentsByTime, comment, commentContext.botUsername)) {
        try {
            if (!await commentContext.isForeignOrigin?.(comment.id)) {
                await dispatchPolledCommand(commentContext, pr, comment, { config, onDeferred });
            }
        } catch (error) {
            onDeferred();
            // A transient failure for one command must not starve other PRs or ordinary follow-ups.
            logger.withCorrelation(commentContext.correlationId).warn({
                repository: `${commentContext.owner}/${commentContext.repo}`, pr: pr.number, commentId: comment.id,
                error: error instanceof Error ? error.message : String(error),
            }, 'PR command intake failed; the next poll will retry');
        }
    }
    return true;
}
