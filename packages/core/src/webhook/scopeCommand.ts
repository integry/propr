/**
 * `/scope <text>`: an owner's scope decision that binds later reviews and fixes.
 *
 * The command starts no agent run. ProPR acknowledges it with a reply whose
 * trailing footer is the same evidence a completed follow-up request carries:
 * a `phase=completed` work-evidence marker naming the comment and an
 * accepted-request marker binding the comment's current body. Reviews read
 * that footer (`collectFollowupRequestEvidence`) and include the decision
 * under authorized follow-up requests; editing the comment afterwards breaks
 * the binding, so the decision drops out until `/scope` is given again in a
 * new comment.
 *
 * Authorization is decided before this module runs, by the same author filter
 * and assignment gate every other slash command passes.
 */

import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { formatGitHubActor } from '@propr/shared';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { withRetry } from '../utils/retryHandler.js';
import type logger from '../utils/logger.js';

/** How long a recorded `/scope` comment is remembered, so a redelivery never acknowledges it twice. */
export const SCOPE_RECORDED_TTL_SECONDS = 90 * 24 * 60 * 60;

const API_FOLLOWUP_MARKER = /\n\n<!-- propr-api-followup:[a-f0-9-]{36} -->$/;

export interface ScopeCommandComment {
    id: number;
    /** The comment body exactly as GitHub stores it; the binding digest is taken over it. */
    body: string;
}

export interface ScopeCommandInput {
    owner: string;
    repo: string;
    prNumber: number;
    comment: ScopeCommandComment;
    commentAuthor: string;
    /** The decision text from the parsed command. */
    text: string;
    /**
     * True when this delivery is an edit. An edited comment whose decision was
     * already recorded is not recorded again; one never recorded (for example a
     * `/scope` that lacked text) is recorded as it now reads.
     */
    edited: boolean;
}

export interface ScopeCommandDeps {
    redisClient: Redis;
    correlatedLogger: Pick<ReturnType<typeof logger.withCorrelation>, 'info' | 'warn'>;
    /** Defaults to the installation's authenticated Octokit. */
    github?: { request: (route: string, parameters: Record<string, unknown>) => Promise<unknown> };
}

export type ScopeCommandOutcome =
    | { state: 'handled' }
    | { state: 'refused'; message: string };

/**
 * Digest of a GitHub comment body, independent of its line endings. Must equal
 * `acceptedRequestDigest` in the app's work-evidence helpers, which reviews use
 * to check the binding.
 */
export function scopeBodyDigest(body: string): string {
    return createHash('sha256').update(body.replace(/\r\n?/g, '\n')).digest('hex');
}

export function scopeRecordedKey(owner: string, repo: string, prNumber: number, commentId: number): string {
    return `pr-scope-recorded:${owner.toLowerCase()}:${repo.toLowerCase()}:${prNumber}:${commentId}`;
}

/** The decision text without the registration marker an API-posted comment ends with. */
export function scopeDecisionText(text: string): string {
    return text.replace(API_FOLLOWUP_MARKER, '').trim();
}

function quote(text: string): string {
    return text.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
}

/**
 * The acknowledgement. Its trailing marker lines are the binding: they must
 * stay last, one per line, exactly as a completion comment writes them.
 */
export function buildScopeAcknowledgement(input: { commentId: number; commentAuthor: string; text: string; body: string }): string {
    const { commentId, commentAuthor, text, body } = input;
    return [
        `📌 **Scope decision recorded** from ${formatGitHubActor(commentAuthor)}`,
        '',
        quote(text),
        '',
        'Reviews of this pull request now treat this decision as an authorized follow-up request, and fixes respect it. '
            + 'No run was started. Editing the comment withdraws the decision; post a new `/scope` comment to record a changed one.',
        '',
        '---',
        `_Processing comment ID: ${commentId}✓_`,
        `<!-- propr:work-evidence phase=completed trigger-comment-ids=${commentId} -->`,
        `<!-- propr:accepted-request comment-id=${commentId} body-sha256=${scopeBodyDigest(body)} -->`,
    ].join('\n');
}

export const SCOPE_USAGE_REPLY = 'ProPR did not record a scope decision: `/scope` needs the decision after the command, for example '
    + '`/scope The retry cap moves to a separate PR.` The text may continue on the lines below the command.';

export const SCOPE_EDITED_REPLY = 'ProPR withdrew the scope decision in your edited `/scope` comment: an edit unbinds a recorded decision, '
    + 'and reviews no longer see it. Post a new `/scope` comment to record the decision again.';

async function reply(input: ScopeCommandInput, deps: ScopeCommandDeps, body: string): Promise<void> {
    const { owner, repo, prNumber } = input;
    const github = deps.github ?? await getAuthenticatedOctokit();
    await withRetry(
        () => github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: prNumber, body }),
        { maxAttempts: 3, baseDelay: 2000, maxDelay: 10000, exponentialBase: 2 },
        `post_scope_reply_${owner}_${repo}_${prNumber}`,
    );
}

/** Replies without failing the delivery: a refusal records nothing, so a lost reply loses nothing. */
async function refuse(input: ScopeCommandInput, deps: ScopeCommandDeps, message: string, body: string): Promise<ScopeCommandOutcome> {
    const { prNumber, comment, commentAuthor } = input;
    deps.correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, message);
    try {
        await reply(input, deps, `${formatGitHubActor(commentAuthor)} ${body}`);
    } catch (error) {
        deps.correlatedLogger.warn({ pullRequestNumber: prNumber, commentId: comment.id, error: (error as Error).message }, 'Failed to post the /scope refusal');
    }
    return { state: 'refused', message };
}

/**
 * Records a `/scope` decision by acknowledging it. Starts no agent run and
 * queues nothing. A refusal (no text, an edited comment) records nothing.
 * Throws when the acknowledgement cannot be posted, so the delivery is retried.
 */
export async function handleScopeCommand(input: ScopeCommandInput, deps: ScopeCommandDeps): Promise<ScopeCommandOutcome> {
    const { owner, repo, prNumber, comment, commentAuthor } = input;
    const text = scopeDecisionText(input.text);
    if (!text) return refuse(input, deps, '/scope requires a decision.', SCOPE_USAGE_REPLY);
    const key = scopeRecordedKey(owner, repo, prNumber, comment.id);
    if (input.edited && await deps.redisClient.get(key)) {
        // An edit unbinds a recorded decision for good. Only the first edit is explained; later edits stay quiet.
        if (await deps.redisClient.set(`${key}:edit-notice`, Date.now().toString(), 'EX', SCOPE_RECORDED_TTL_SECONDS, 'NX') !== 'OK') {
            return { state: 'refused', message: 'An edited /scope comment is not recorded again.' };
        }
        return refuse(input, deps, 'An edited /scope comment is not recorded again.', SCOPE_EDITED_REPLY);
    }
    if (await deps.redisClient.set(key, Date.now().toString(), 'EX', SCOPE_RECORDED_TTL_SECONDS, 'NX') !== 'OK') {
        deps.correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id }, '/scope decision already recorded, skipping');
        return { state: 'handled' };
    }
    try {
        await reply(input, deps, buildScopeAcknowledgement({ commentId: comment.id, commentAuthor, text, body: comment.body }));
    } catch (error) {
        await deps.redisClient.del(key).catch(() => undefined);
        throw error;
    }
    deps.correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, '/scope decision recorded; no run started');
    return { state: 'handled' };
}
