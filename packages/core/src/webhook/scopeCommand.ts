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
import { isSystemBotLogin } from './followupAssignmentGate.js';
import type logger from '../utils/logger.js';

/**
 * How long Redis caches a confirmed `/scope` record. The acknowledgement on
 * GitHub is the durable record; after expiry it is read from there again.
 */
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
     * already acknowledged (per Redis or ProPR's reply on GitHub) is not recorded again; one never recorded (for example a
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
    | { state: 'refused'; message: string; replyPosted?: boolean };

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

const LIST_COMMENTS_ROUTE = 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments';
const FOOTER_MARKER_LINE = /^<!-- propr:(?:work-evidence|accepted-request) [^>]*-->$/;
const COMPLETED_EVIDENCE = /^<!-- propr:work-evidence phase=completed trigger-comment-ids=(\d+(?:,\d+)*) -->$/;
const ACCEPTED_REQUEST = /^<!-- propr:accepted-request comment-id=(\d+) body-sha256=([a-f0-9]{64}) -->$/;
const RECORDED_PREFIX = 'acknowledged:';

type GitHubClient = NonNullable<ScopeCommandDeps['github']>;
type ListedComment = { user?: { login?: string } | null; body?: string | null };

async function githubClient(deps: ScopeCommandDeps): Promise<GitHubClient> {
    return deps.github ?? await getAuthenticatedOctokit();
}

async function reply(input: ScopeCommandInput, deps: ScopeCommandDeps, body: string): Promise<void> {
    const { owner, repo, prNumber } = input;
    const github = await githubClient(deps);
    await withRetry(
        () => github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: prNumber, body }),
        { maxAttempts: 3, baseDelay: 2000, maxDelay: 10000, exponentialBase: 2 },
        `post_scope_reply_${owner}_${repo}_${prNumber}`,
    );
}

/**
 * The body digests ProPR's own comments bound for this comment, read the way
 * reviews read them: a trailing footer that completes the comment and binds
 * a digest. Empty when ProPR never acknowledged it. This is the durable
 * record; Redis only caches it.
 */
export function acknowledgedScopeDigests(comments: readonly ListedComment[], commentId: number): Set<string> {
    const digests = new Set<string>();
    for (const comment of comments) {
        if (!comment.body || !comment.user?.login || !isSystemBotLogin(comment.user.login)) continue;
        const lines = comment.body.replace(/\r\n?/g, '\n').trimEnd().split('\n');
        let start = lines.length;
        while (start > 0 && FOOTER_MARKER_LINE.test(lines[start - 1])) start--;
        const footer = lines.slice(start);
        const completes = footer.some(line => COMPLETED_EVIDENCE.exec(line)?.[1].split(',').includes(String(commentId)));
        if (!completes) continue;
        for (const line of footer) {
            const match = ACCEPTED_REQUEST.exec(line);
            if (match && match[1] === String(commentId)) digests.add(match[2]);
        }
    }
    return digests;
}

async function fetchAcknowledgedDigests(input: ScopeCommandInput, deps: ScopeCommandDeps): Promise<Set<string>> {
    const { owner, repo, prNumber, comment } = input;
    const github = await githubClient(deps);
    const comments: ListedComment[] = [];
    for (let page = 1; ; page++) {
        const response = await withRetry(
            () => github.request(LIST_COMMENTS_ROUTE, { owner, repo, issue_number: prNumber, per_page: 100, page }),
            { maxAttempts: 3, baseDelay: 2000, maxDelay: 10000, exponentialBase: 2 },
            `get_scope_acknowledgements_${owner}_${repo}_${prNumber}`,
        ) as { data?: ListedComment[] } | undefined;
        const data = Array.isArray(response?.data) ? response.data : [];
        comments.push(...data);
        if (data.length < 100) break;
    }
    return acknowledgedScopeDigests(comments, comment.id);
}

/**
 * The digests this comment was acknowledged with: the Redis record when it is
 * a confirmed one, otherwise ProPR's acknowledgements on GitHub (which outlive
 * the Redis TTL and an attempt interrupted between posting and recording).
 */
async function acknowledgedDigests(input: ScopeCommandInput, deps: ScopeCommandDeps, key: string): Promise<Set<string>> {
    const recorded = await deps.redisClient.get(key);
    if (recorded?.startsWith(RECORDED_PREFIX)) return new Set(recorded.slice(RECORDED_PREFIX.length).split(',').filter(Boolean));
    const digests = await fetchAcknowledgedDigests(input, deps);
    if (digests.size > 0) await rememberAcknowledged(deps, key, digests);
    return digests;
}

async function rememberAcknowledged(deps: ScopeCommandDeps, key: string, digests: Iterable<string>): Promise<void> {
    await deps.redisClient.set(key, `${RECORDED_PREFIX}${[...digests].join(',')}`, 'EX', SCOPE_RECORDED_TTL_SECONDS);
}

/** Replies without failing the delivery: a refusal records nothing, so a lost reply loses nothing. */
async function refuse(input: ScopeCommandInput, deps: ScopeCommandDeps, message: string, body: string): Promise<ScopeCommandOutcome> {
    const { prNumber, comment, commentAuthor } = input;
    deps.correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, message);
    try {
        await reply(input, deps, `${formatGitHubActor(commentAuthor)} ${body}`);
        return { state: 'refused', message, replyPosted: true };
    } catch (error) {
        deps.correlatedLogger.warn({ pullRequestNumber: prNumber, commentId: comment.id, error: (error as Error).message }, 'Failed to post the /scope refusal');
    }
    return { state: 'refused', message };
}

/**
 * Records a `/scope` decision by acknowledging it. Starts no agent run and
 * queues nothing. A refusal (no text, an edited comment) records nothing.
 * Throws when the acknowledgement cannot be posted, so the delivery is retried.
 *
 * Whether the comment was already acknowledged is decided from a confirmed
 * record only — the Redis cache written after the acknowledgement posts, or
 * the acknowledgement itself on GitHub — never from an attempt that may have
 * been interrupted. Concurrent deliveries are serialized by the caller's claim.
 */
export async function handleScopeCommand(input: ScopeCommandInput, deps: ScopeCommandDeps): Promise<ScopeCommandOutcome> {
    const { owner, repo, prNumber, comment, commentAuthor } = input;
    const text = scopeDecisionText(input.text);
    if (!text) return refuse(input, deps, '/scope requires a decision.', SCOPE_USAGE_REPLY);
    const key = scopeRecordedKey(owner, repo, prNumber, comment.id);
    const digest = scopeBodyDigest(comment.body);
    const acknowledged = await acknowledgedDigests(input, deps, key);
    if (acknowledged.size > 0) {
        if (!input.edited || acknowledged.has(digest)) {
            deps.correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id }, '/scope decision already recorded, skipping');
            return { state: 'handled' };
        }
        // An edit unbinds a recorded decision for good. Only the first edit is explained; later edits stay quiet.
        if (await deps.redisClient.set(`${key}:edit-notice`, Date.now().toString(), 'EX', SCOPE_RECORDED_TTL_SECONDS, 'NX') !== 'OK') {
            return { state: 'refused', message: 'An edited /scope comment is not recorded again.' };
        }
        return refuse(input, deps, 'An edited /scope comment is not recorded again.', SCOPE_EDITED_REPLY);
    }
    await reply(input, deps, buildScopeAcknowledgement({ commentId: comment.id, commentAuthor, text, body: comment.body }));
    // A lost write only costs a GitHub read on the next delivery, which finds the acknowledgement.
    await rememberAcknowledged(deps, key, [digest]).catch(error => {
        deps.correlatedLogger.warn({ pullRequestNumber: prNumber, commentId: comment.id, error: (error as Error).message }, 'Failed to cache the /scope record');
    });
    deps.correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, '/scope decision recorded; no run started');
    return { state: 'handled' };
}
