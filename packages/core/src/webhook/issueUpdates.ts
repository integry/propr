import { key, needsIssueRedirect, pollWatchKey, recordObservation, normalizeIssueText } from './issueUpdateRecord.js';
export { normalizeIssueText, ISSUE_UPDATE_DRAINS_KEY, ISSUE_UPDATE_PENDING_DRAIN_SECONDS };
import { createHash, randomUUID } from 'node:crypto';
import type { IssueCommentEvent, IssuesEvent } from '@octokit/webhooks-types';
import type { Redis } from 'ioredis';
import { loadFollowupIgnoreKeywords, loadPrimaryProcessingLabels } from '../config/configManager.js';
import { getBotUsername } from '../daemon/configLoader.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { githubWritePermission } from '../plugins/pluginCommands.js';
import { checkCommentIgnore, filterCommentByAuthor } from '../utils/commentFilters.js';
import { activeIssueForUpdates } from './issueUpdateActivity.js';
import { ISSUE_UPDATE_DRAINS_KEY, ISSUE_UPDATE_PENDING_DRAIN_SECONDS, ISSUE_UPDATE_RETENTION_SECONDS as WEEK, pendingIssueHandoff, retainIndexedDrain } from './issueUpdateHandoff.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';

export type IssueUpdateTarget = { repoOwner: string; repoName: string; number: number };
export type IssueUpdate = {
    kind: 'body' | 'comment'; actor: string; time: number; text: string;
    before?: string; commentId?: number; id: string;
    /**
     * For a comment, a hash of the issue body its webhook payload carried: the
     * body when the comment was created. It orders the comment against body
     * edits in the same second. Absent from updates stored before it existed.
     */
    issueBodyHash?: string;
    /**
     * For a body edit, GitHub's delivery id. A redelivery carries the same id,
     * so it is still recorded once, while a maintainer repeating an identical
     * edit in the same second (A → B, B → A, A → B) is a distinct delivery and
     * is kept. Absent when the delivery id is unknown, and from updates stored
     * before it existed.
     */
    deliveryId?: string;
};
type UpdateStore = Pick<Redis, 'eval' | 'zrangebyscore' | 'get' | 'set' | 'del' | 'hset' | 'hdel' | 'hgetall' | 'hmget'>;
type IssueEvent = IssueCommentEvent | IssuesEvent;
const CLEAR_PR = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end; return 0`;
// Pull request numbers only grow within a repository, so a retried drain for
// an older PR never replaces the pointer a later task already published.
const RECORD_PR_IF_NEWER = `local current = tonumber(redis.call('get', KEYS[1]))
if current and current > tonumber(ARGV[1]) then return 0 end; redis.call('set', KEYS[1], ARGV[1]); return 1`;
// Releases a retained obligation only if it is still the version being
// settled: a concurrent writer may have replaced it with one still owed.
const HDEL_IF_UNCHANGED = `if redis.call('hget', KEYS[1], ARGV[1]) == ARGV[2] then return redis.call('hdel', KEYS[1], ARGV[1]) end; return 0`;
const releaseIfUnchanged = (redis: UpdateStore, hash: string, field: string, version: string) =>
    redis.eval(HDEL_IF_UNCHANGED, 1, hash, field, version);
// Retains a redirection for a drain replayed from the sweep's snapshot: only
// while that drain version is still retained (not settled, nor retained again
// since), and never over a redirection already retained, which may be newer.
const RETAIN_FROM_DRAIN_SNAPSHOT = `if redis.call('hget', KEYS[1], ARGV[1]) ~= ARGV[2] then return -1 end
return redis.call('hsetnx', KEYS[2], ARGV[3], ARGV[4])`;

/** Redirections owed to an opened PR, retried by the sweep until routing settles. */
export const ISSUE_UPDATE_REDIRECTS_KEY = 'issue-updates:v1:redirects';
const SENT = 'sent';
/**
 * How long a router may hold a notice claim. It covers two GitHub requests and
 * is far shorter than an obligation's retention, so a claim abandoned by a
 * crashed router lapses and the sweep retries well before the obligation expires.
 */
export const ISSUE_UPDATE_NOTICE_LEASE_SECONDS = 10 * 60;

const normalized = normalizeIssueText;
const bodyHash = (body: string) => createHash('sha256').update(normalized(body)).digest('hex');

export function identifyIssueUpdate(payload: IssueEvent, deliveryId?: string): IssueUpdate | null {
    const { issue, sender } = payload;
    if (issue.pull_request || issue.state !== 'open' || !sender?.login) return null;
    let update: Omit<IssueUpdate, 'id'>;
    if ('comment' in payload && payload.action === 'created') {
        const { comment } = payload;
        if (comment.user.login !== sender.login || !normalized(comment.body)) return null;
        update = { kind: 'comment', actor: sender.login, time: Date.parse(comment.created_at), text: comment.body, commentId: comment.id };
    } else if (!('comment' in payload) && payload.action === 'edited' && payload.changes.body) {
        const before = payload.changes.body.from ?? '';
        const text = issue.body ?? '';
        if (normalized(before) === normalized(text)) return null;
        update = { kind: 'body', actor: sender.login, time: Date.parse(issue.updated_at), before, text, ...(deliveryId ? { deliveryId } : {}) };
    } else return null;
    if (!Number.isFinite(update.time)) return null;
    // The id predates the ordering evidence; keep it stable for stored updates.
    // A body edit's id includes its delivery id when known: its content alone
    // cannot tell a redelivery from the same edit made again.
    const id = createHash('sha256').update(JSON.stringify(update)).digest('hex');
    return { ...update, id, ...(update.kind === 'comment' && typeof issue.body === 'string' ? { issueBodyHash: bodyHash(issue.body) } : {}) };
}

/** Chronological order, and the updates whose position in it is not established. */
export type IssueUpdateOrder = { ordered: IssueUpdate[]; uncertain: Set<string> };

/** Beyond this many search steps, tied body edits are reported uncertain. */
const MAX_CHAIN_STEPS = 10_000;

/**
 * The orderings of tied body edits in which each edit starts from the body
 * the previous one produced (the first from `start` when given). Identical
 * edits are interchangeable, so orderings differing only among them count
 * once. Stops at `limit` orderings; null when the search is too large.
 */
function completeChains(group: readonly IssueUpdate[], start: string | undefined, limit: number): IssueUpdate[][] | null {
    const links = group.map(update => ({ update, before: normalized(update.before ?? ''), after: normalized(update.text) }));
    const found: IssueUpdate[][] = [];
    const path: IssueUpdate[] = [];
    const used = new Set<number>();
    let steps = 0;
    const extend = (current: string | undefined): boolean => {
        if (++steps > MAX_CHAIN_STEPS) return false;
        if (path.length === links.length) {
            found.push([...path]);
            return found.length < limit;
        }
        const tried = new Set<string>();
        for (const [index, link] of links.entries()) {
            if (used.has(index) || (current !== undefined && link.before !== current)) continue;
            const signature = JSON.stringify([link.before, link.after]);
            if (tried.has(signature)) continue;
            tried.add(signature);
            used.add(index);
            path.push(link.update);
            const proceed = extend(link.after);
            path.pop();
            used.delete(index);
            if (!proceed) return false;
        }
        return true;
    };
    return extend(start) || found.length >= limit ? found : null;
}

/** A deterministic chain when the edits do not establish one: follows `current`, else an edit no other tied edit produced the body for. */
function greedyChain(group: readonly IssueUpdate[], current: string | undefined): IssueUpdate[] {
    const pending = [...group];
    const edits: IssueUpdate[] = [];
    while (pending.length) {
        let next = current === undefined ? -1 : pending.findIndex(update => normalized(update.before ?? '') === current);
        if (next < 0) next = pending.findIndex(update => !pending.some(other => other !== update && normalized(other.text) === normalized(update.before ?? '')));
        const [edit] = pending.splice(Math.max(next, 0), 1);
        edits.push(edit);
        current = normalized(edit.text);
    }
    return edits;
}

/**
 * Resolves body edits tied on one timestamp by following each edit's `before`
 * to the body the previous edit produced, starting from `current` when known.
 * The order is certain only when exactly one complete chain exists: several
 * edits from the same body, repeated bodies, or a broken chain can otherwise
 * admit orderings with a different final scope.
 */
function chainBodyEdits(group: readonly IssueUpdate[], current: string | undefined): { edits: IssueUpdate[]; certain: boolean } {
    if (group.length < 2) return { edits: [...group], certain: true };
    // From the known body first; failing that (an unstored edit preceded the group), from any body.
    for (const start of current === undefined ? [undefined] : [current, undefined]) {
        const chains = completeChains(group, start, 2);
        if (chains?.length === 1) return { edits: chains[0], certain: true };
        if (!chains || chains.length > 1) break;
    }
    return { edits: greedyChain(group, current), certain: false };
}

/**
 * Places each tied comment among the tied body edits by the body its payload
 * observed: position `p` means after the first `p` edits. Returns null when
 * any comment's position is unknown, ambiguous, or out of creation order.
 */
function commentPositions(comments: readonly IssueUpdate[], edits: readonly IssueUpdate[]): number[] | null {
    const positions: number[] = [];
    for (const comment of comments) {
        if (!comment.issueBodyHash) return null;
        const matches = new Set<number>();
        edits.forEach((edit, index) => {
            if (bodyHash(edit.before ?? '') === comment.issueBodyHash) matches.add(index);
            if (bodyHash(edit.text) === comment.issueBodyHash) matches.add(index + 1);
        });
        if (matches.size !== 1) return null;
        const [position] = matches;
        if (positions.length && position < positions[positions.length - 1]) return null;
        positions.push(position);
    }
    return positions;
}

/**
 * Orders updates chronologically. Webhook timestamps have one-second
 * resolution and Redis returns equal-score members lexicographically, so ties
 * are resolved from the updates themselves: comments by their increasing
 * GitHub id, body edits by their before/after chain (starting from `startBody`
 * when it is known), and a comment against body edits by the issue body its
 * payload observed. Where the same second's body edits admit more than one
 * chain, or a comment and a body edit in it cannot be ordered that way, all of
 * that second's updates are reported uncertain rather than letting storage
 * order decide which supersedes the other.
 */
export function resolveIssueUpdateOrder(updates: readonly IssueUpdate[], startBody?: string | null): IssueUpdateOrder {
    const byTime = [...updates].sort((x, y) => x.time - y.time);
    const ordered: IssueUpdate[] = [];
    const uncertain = new Set<string>();
    let current = startBody == null ? undefined : normalized(startBody);
    for (let start = 0; start < byTime.length;) {
        let end = start;
        while (end < byTime.length && byTime[end].time === byTime[start].time) end++;
        const group = byTime.slice(start, end);
        start = end;
        const comments = group.filter(update => update.kind === 'comment')
            .sort((x, y) => (x.commentId ?? Number.MAX_SAFE_INTEGER) - (y.commentId ?? Number.MAX_SAFE_INTEGER));
        const { edits, certain } = chainBodyEdits(group.filter(update => update.kind === 'body'), current);
        if (edits.length) current = normalized(edits[edits.length - 1].text);
        const positions = !certain ? null : edits.length && comments.length ? commentPositions(comments, edits) : comments.map(() => 0);
        if (!positions) {
            // Unordered evidence: keep a deterministic order, but flag it.
            group.forEach(update => uncertain.add(update.id));
            ordered.push(...comments, ...edits);
            continue;
        }
        let placed = 0;
        edits.forEach((edit, index) => {
            while (placed < comments.length && positions[placed] <= index) ordered.push(comments[placed++]);
            ordered.push(edit);
        });
        ordered.push(...comments.slice(placed));
    }
    return { ordered, uncertain };
}

export function orderIssueUpdates(updates: readonly IssueUpdate[], startBody?: string | null): IssueUpdate[] {
    return resolveIssueUpdateOrder(updates, startBody).ordered;
}

export async function readIssueUpdates(redis: UpdateStore, target: IssueUpdateTarget, since: number): Promise<IssueUpdate[]> {
    const rows = await redis.zrangebyscore(key(target), since, '+inf');
    return orderIssueUpdates(rows.map(row => JSON.parse(row) as IssueUpdate));
}

export async function recordIssueUpdatePullRequest(redis: UpdateStore, target: IssueUpdateTarget, number: number): Promise<void> {
    // A new task may supersede an earlier, closed PR; its pointer must win.
    await redis.set(`${key(target)}:pr`, String(number));
}

interface IntakeDeps {
    /** Paused intake must record late context without posting any GitHub notices. */
    deferRedirect?: boolean;
    redis: UpdateStore;
    triggers?: () => Promise<string[]>;
    ignored?: () => Promise<string[]>;
    mayWrite?: typeof githubWritePermission;
    authorAllowed?: (actor: string, type: string, correlationId: string) => boolean;
    routeToPullRequest?: (target: IssueUpdateTarget, pr: number, update: IssueUpdate) => Promise<boolean>;
}

/** The hidden marker identifying the notice posted for one update. */
export const issueUpdateNoticeMarker = (update: Pick<IssueUpdate, 'id'>) => `<!-- propr-issue-update:${update.id} -->`;

type NoticeComment = { body?: string | null; user?: { login?: string; type?: string } | null };
type NoticeClient = { request: (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown; headers?: Record<string, unknown> }> };

/** Whether ProPR (not a user quoting the marker) posted the update's notice. */
function isPostedNotice(comment: NoticeComment, marker: string): boolean {
    if (!comment.body?.includes(marker)) return false;
    const bot = getBotUsername()?.toLowerCase();
    const login = comment.user?.login?.toLowerCase();
    return comment.user?.type === 'Bot' || Boolean(bot && login === bot);
}

/**
 * Whether the update's notice is already on the issue. A router can post the
 * notice and then fail to record it as sent, so a retry reconciles with the
 * issue's comments before posting. Only comments updated since the update was
 * issued can carry its notice.
 */
async function findPostedNotice(octokit: NoticeClient, target: IssueUpdateTarget, update: IssueUpdate): Promise<boolean> {
    const marker = issueUpdateNoticeMarker(update);
    for (let page = 1; ; page++) {
        const { data, headers } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner: target.repoOwner, repo: target.repoName, issue_number: target.number,
            since: new Date(update.time).toISOString(), per_page: 100, page });
        const comments = data as NoticeComment[];
        if (comments.some(comment => isPostedNotice(comment, marker))) return true;
        const link = headers?.link;
        if (!comments.length || typeof link !== 'string' || !link.includes('rel="next"')) return false;
    }
}

/**
 * Posts the issue notice directing an update to `pr`, unless the notice is
 * already posted. Returns false only when the PR is no longer open.
 */
export async function postIssueUpdateNotice(octokit: NoticeClient, target: IssueUpdateTarget, pr: number, update: IssueUpdate): Promise<boolean> {
    const refs = { owner: target.repoOwner, repo: target.repoName };
    // An earlier attempt's notice settles the redirection whatever the PR's state now.
    if (await findPostedNotice(octokit, target, update)) return true;
    try {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { ...refs, pull_number: pr });
        if ((data as { state?: string }).state !== 'open') return false;
    } catch (error) {
        if ((error as { status?: number }).status === 404) return false;
        throw error;
    }
    await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...refs, issue_number: target.number,
        body: `The implementation now has a pull request (#${pr}). Please post this issue update there so it can be picked up as a follow-up.\n\n${issueUpdateNoticeMarker(update)}` });
    return true;
}

async function routeToPullRequest(target: IssueUpdateTarget, pr: number, update: IssueUpdate): Promise<boolean> {
    return postIssueUpdateNotice(await getAuthenticatedOctokit() as unknown as NoticeClient, target, pr, update);
}

function isHumanActor(update: IssueUpdate, actorType: string): boolean {
    const actor = update.actor.toLowerCase();
    return actorType === 'User' && !actor.includes('[bot]') && actor !== getBotUsername()?.toLowerCase();
}

async function rejectUnauthorizedUpdate(update: IssueUpdate, target: IssueUpdateTarget, context: { actorType: string; correlationId: string },
    deps: Pick<IntakeDeps, 'ignored' | 'mayWrite' | 'authorAllowed'>): Promise<DeliveryDisposition | null> {
    const { actorType, correlationId } = context;
    const authorAllowed = deps.authorAllowed ?? ((actor, type, id) => !filterCommentByAuthor(actor, type, id).shouldFilter);
    if (!authorAllowed(update.actor, actorType, correlationId)) return { status: 'ignored', reason: 'filtered_author' };
    if (checkCommentIgnore(update.text, await (deps.ignored ?? loadFollowupIgnoreKeywords)(), correlationId).shouldIgnore) return { status: 'ignored', reason: 'ignore_keyword' };
    if (!await (deps.mayWrite ?? githubWritePermission)(`${target.repoOwner}/${target.repoName}`, update.actor)) return { status: 'ignored', reason: 'filtered_author' };
    return null;
}

/**
 * Whether a comment would pass intake's late-update authorization. Used for a
 * comment whose creation cannot be placed before the trigger, so it reaches
 * the agent only on the same terms as a late update.
 */
export async function isAuthorizedIssueUpdateComment(target: IssueUpdateTarget, comment: { actor: string; actorType: string; text: string },
    correlationId: string, deps: Pick<IntakeDeps, 'ignored' | 'mayWrite' | 'authorAllowed'> = {}): Promise<boolean> {
    const update: IssueUpdate = { kind: 'comment', actor: comment.actor, time: 0, text: comment.text, id: '' };
    return isAuthorizedIssueUpdate(target, update, { actorType: comment.actorType, correlationId }, deps);
}

export async function isAuthorizedIssueUpdate(target: IssueUpdateTarget, update: IssueUpdate, context: { actorType: string; correlationId: string },
    deps: Pick<IntakeDeps, 'ignored' | 'mayWrite' | 'authorAllowed'> = {}): Promise<boolean> {
    // Deleting the entire body is a real scope change. Only comments require text.
    if (!update.actor || !isHumanActor(update, context.actorType) || (update.kind === 'comment' && !normalized(update.text))) return false;
    return !await rejectUnauthorizedUpdate(update, target, context, deps);
}

/** Never grant a new actor write access just because an issue already has a trigger. */
export async function processIssueUpdate(payload: IssueEvent, correlationId: string, deps: IntakeDeps, deliveryId?: string): Promise<DeliveryDisposition | null> {
    const update = identifyIssueUpdate(payload, deliveryId);
    if (!update) return null;
    const { issue, repository, sender } = payload;
    const target = { repoOwner: repository.owner.login, repoName: repository.name, number: issue.number };
    const actorType = sender?.type ?? '';
    if (!isHumanActor(update, actorType)) return null;
    const pr = Number(await deps.redis.get(`${key(target)}:pr`));
    const active = async () => activeIssueForUpdates(payload, await (deps.triggers ?? loadPrimaryProcessingLabels)(), update.time,
        () => pendingIssueHandoff(deps.redis, key(target), update.time));
    if (!pr && !await active()) return null;
    const rejected = await rejectUnauthorizedUpdate(update, target, { actorType, correlationId }, deps);
    if (rejected) return rejected;
    for (let attempt = 0; attempt < 3; attempt++) {
        const opened = await recordObservation(deps.redis, target, update, false);
        if (opened < 0) return { status: 'ignored', reason: 'duplicate_delivery' };
        if (!opened) return { status: 'accepted', billing: { seatConsumed: false } };
        const routed = await directIssueUpdateToPullRequest(deps.redis, target, {
            pr: opened, update, route: deps.routeToPullRequest, defer: deps.deferRedirect,
        });
        if (routed) return routed;
        await deps.redis.eval(CLEAR_PR, 1, `${key(target)}:pr`, String(opened));
        // The PR is closed: only an unfinished execution can still use the update.
        if (!await active()) return null;
    }
    throw new Error('Issue update PR changed during intake; retry delivery');
}

type RedirectObligation = { target: IssueUpdateTarget; pr: number; update: IssueUpdate; owedAt: number };
/**
 * One obligation per update and destination PR: a redirection owed to one PR
 * (a matrix sibling's) must not be replaced, or released, by a router
 * settling the same update for another PR. A posted notice settles them all.
 */
const obligationField = (target: IssueUpdateTarget, update: IssueUpdate, pr: number) => `${key(target)}|${update.id}|pr:${pr}`;

/**
 * Routes one update to `pr`. A new redirection is retained before routing;
 * pass `retained` (the obligation version the redirect sweep read) to retry
 * one already retained without writing it: the sweep's snapshot may be older
 * than a version retained since, which must not be replaced.
 */
export async function directIssueUpdateToPullRequest(redis: UpdateStore, target: IssueUpdateTarget,
    notice: { pr: number; update: IssueUpdate; route?: IntakeDeps['routeToPullRequest']; owedAt?: number; retained?: string; defer?: boolean }): Promise<DeliveryDisposition | null> {
    const { pr, update, route = routeToPullRequest } = notice;
    const claim = `${key(target)}:notice:${update.id}`;
    const field = obligationField(target, update, pr);
    // Retain the obligation before routing; only a settled outcome releases it.
    const version = notice.retained ?? JSON.stringify({ target, pr, update, owedAt: notice.owedAt ?? Date.now() } satisfies RedirectObligation);
    if (notice.retained === undefined) await redis.hset(ISSUE_UPDATE_REDIRECTS_KEY, field, version);
    // The sweep will claim the retained notice after intake resumes.
    if (notice.defer) return { status: 'accepted', billing: { seatConsumed: false } };
    // The claim is a bounded lease owned by this attempt, distinct from the
    // longer-lived sent marker; a lapsed lease makes the obligation retryable.
    const token = randomUUID();
    if (await redis.set(claim, token, 'EX', ISSUE_UPDATE_NOTICE_LEASE_SECONDS, 'NX') !== 'OK') {
        // Another router holds the claim; it is settled only once that router has posted.
        // A posted notice settles the update for every PR, whichever version is retained.
        if (await redis.get(claim) === SENT) await redis.hdel(ISSUE_UPDATE_REDIRECTS_KEY, field);
        return { status: 'ignored', reason: 'duplicate_delivery' };
    }
    // Release only our own lease: if it lapsed, a later router may own the claim or have marked it sent.
    const release = () => redis.eval(CLEAR_PR, 1, claim, token);
    let routed: boolean;
    try {
        routed = await route(target, pr, update);
    } catch (error) {
        await release();
        throw error;
    }
    if (routed) {
        // The notice is posted, whoever holds the claim now: record that durably.
        await redis.set(claim, SENT, 'EX', WEEK);
        await redis.hdel(ISSUE_UPDATE_REDIRECTS_KEY, field);
        return { status: 'accepted', billing: { seatConsumed: false } };
    }
    // This PR is no longer open: release only the obligation this attempt
    // settled. One owed to another PR, or rewritten meanwhile, stays owed and
    // is retried once the claim is released.
    await release();
    await releaseIfUnchanged(redis, ISSUE_UPDATE_REDIRECTS_KEY, field, version);
    return null;
}

type PollDrain = { polling?: { body: string | null; retryCommentId?: number; contextCommentIds?: number[] } };
type DrainObligation = PollDrain & { target: IssueUpdateTarget; pr?: number; branch?: string; publicationTaskId?: string; since: number; applied: string[]; owedAt: number };
const drainField = (target: IssueUpdateTarget, pr: number) => `${key(target)}|pr:${pr}`;
const pendingDrainField = (target: IssueUpdateTarget, branch: string) => `${key(target)}|branch:${branch}`;

/**
 * Retains the final drain before post-processing can open a PR for `branch`,
 * so updates arriving after the last agent checkpoint stay owed to whatever PR
 * is opened even if the worker cannot record the drain afterwards. The worker
 * must not proceed to open a PR when this fails.
 */
export async function retainIssueUpdateDrain(redis: UpdateStore, target: IssueUpdateTarget,
    drain: PollDrain & { branch: string; publicationTaskId?: string; since: number; applied: Iterable<string>; owedAt?: number }): Promise<void> {
    const obligation: DrainObligation = { polling: drain.polling, target, branch: drain.branch, publicationTaskId: drain.publicationTaskId, since: drain.since, applied: [...drain.applied], owedAt: drain.owedAt ?? Date.now() };
    await retainIndexedDrain(redis, key(target), pendingDrainField(target, drain.branch), JSON.stringify(obligation));
}

const PROMOTE_EXACT_DRAIN = `if redis.call('hget', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call('hset', KEYS[1], ARGV[1], ARGV[3]); return 1`;

async function ownBranchDrain(redis: UpdateStore, target: IssueUpdateTarget, branch: string, taskId: string) {
    const field = pendingDrainField(target, branch);
    const [raw] = await redis.hmget(ISSUE_UPDATE_DRAINS_KEY, field);
    if (!raw) return null;
    const drain = JSON.parse(raw) as DrainObligation;
    return drain.publicationTaskId === taskId && drain.branch === branch ? { field, raw, drain } : null;
}

/** Only an independently verified publication receipt can unlock this task's
 * drain. Keep the existing indexed field so late issue updates stay covered. */
export async function promoteIssueUpdatePublication(redis: UpdateStore, target: IssueUpdateTarget,
    branch: string, taskId: string, pullRequestNumber: number): Promise<void> {
    const owned = await ownBranchDrain(redis, target, branch, taskId);
    if (!owned || owned.drain.pr !== undefined) return;
    const exact = { ...owned.drain, pr: pullRequestNumber };
    await redis.eval(PROMOTE_EXACT_DRAIN, 1, ISSUE_UPDATE_DRAINS_KEY, owned.field, owned.raw, JSON.stringify(exact));
}

/** Releases a drain retained for a branch on which no PR was opened. */
export async function releaseIssueUpdateDrain(redis: UpdateStore, target: IssueUpdateTarget, branch: string, taskId?: string, prNumber?: number): Promise<void> {
    if (!taskId) {
        await redis.hdel(ISSUE_UPDATE_DRAINS_KEY, pendingDrainField(target, branch));
        return;
    }
    const owned = await ownBranchDrain(redis, target, branch, taskId);
    if (owned && (owned.drain.pr === undefined || owned.drain.pr === prNumber)) await releaseIfUnchanged(redis, ISSUE_UPDATE_DRAINS_KEY, owned.field, owned.raw);
}

/**
 * Publishes an opened PR's pointer and hands every update the worker did not
 * apply to the redirect sweep as its own obligation. The drain itself is
 * retained first and released only after the pointer is published and every
 * pending update is retained, so a failure at any step stays retryable. A
 * drain retained earlier for the PR's branch is released with it.
 * @returns the updates now owed a redirection to the PR.
 */
export async function drainIssueUpdatesToPullRequest(redis: UpdateStore, target: IssueUpdateTarget,
    drain: PollDrain & { pr: number; since: number; applied: Iterable<string>; branch?: string; publicationTaskId?: string; owedAt?: number }): Promise<IssueUpdate[]> {
    const field = drainField(target, drain.pr);
    const obligation: DrainObligation = { polling: drain.polling, target, pr: drain.pr, since: drain.since, applied: [...drain.applied], owedAt: drain.owedAt ?? Date.now() };
    const version = JSON.stringify(obligation);
    await retainIndexedDrain(redis, key(target), field, version);
    const unhandled = await publishDrain(redis, target, { ...obligation, pr: drain.pr }, async update => {
        await redis.hset(ISSUE_UPDATE_REDIRECTS_KEY, obligationField(target, update, drain.pr),
            JSON.stringify({ target, pr: drain.pr, update, owedAt: obligation.owedAt } satisfies RedirectObligation));
        return true;
    });
    // Release only the versions this drain settled; a drain retained again
    // meanwhile (a retry with another applied set) stays owed.
    await releaseIfUnchanged(redis, ISSUE_UPDATE_DRAINS_KEY, field, version);
    if (drain.branch) await releaseIssueUpdateDrain(redis, target, drain.branch, drain.publicationTaskId, drain.pr);
    return unhandled;
}

/**
 * Publishes the PR pointer and retains, through `retain`, a redirection for
 * each update the drain did not apply. Stops at the first `retain` that
 * reports the drain is no longer owed.
 * @returns the updates owed a redirection; none when the drain was not owed.
 */
async function publishDrain(redis: UpdateStore, target: IssueUpdateTarget, drain: PollDrain & { pr: number; since: number; applied: readonly string[] },
    retain: (update: IssueUpdate) => Promise<boolean>): Promise<IssueUpdate[]> {
    await redis.eval(RECORD_PR_IF_NEWER, 1, `${key(target)}:pr`, String(drain.pr));
    if (drain.polling) {
        // Retain only the issue coordinates and its boundary, not the job or
        // credentials. A replay of the retained branch drain installs this too.
        const { repoOwner, repoName, number } = target;
        await redis.set(pollWatchKey(repoOwner, repoName, drain.pr), JSON.stringify({
            number, since: drain.since, applied: drain.applied, ...drain.polling,
        }), 'EX', WEEK);
    }
    const needsRedirect = needsIssueRedirect(drain.applied, drain.polling?.contextCommentIds);
    // Capture arrivals between the final agent checkpoint and PR publication.
    const unhandled = (await readIssueUpdates(redis, target, drain.since)).filter(needsRedirect);
    for (const update of unhandled) if (!await retain(update)) return [];
    return unhandled;
}

/**
 * Replays a drain the sweep read as `raw` from `field`, without writing the
 * drain: `raw` is still retained (or settled, or retained again since).
 * Redirections are retained only while `raw` is still the retained version,
 * and never over one already retained, which may be newer than the
 * snapshot's `owedAt`. `raw` is released only once its redirections are retained.
 */
async function replayDrain(redis: UpdateStore, field: string, raw: string, drain: DrainObligation & { pr: number }): Promise<void> {
    const { target, pr } = drain;
    let owed = true;
    await publishDrain(redis, target, drain, async update => {
        const retained = Number(await redis.eval(RETAIN_FROM_DRAIN_SNAPSHOT, 2, ISSUE_UPDATE_DRAINS_KEY, ISSUE_UPDATE_REDIRECTS_KEY, field, raw,
            obligationField(target, update, pr), JSON.stringify({ target, pr, update, owedAt: drain.owedAt } satisfies RedirectObligation)));
        owed = retained !== -1;
        return owed;
    });
    if (owed) await releaseIfUnchanged(redis, ISSUE_UPDATE_DRAINS_KEY, field, raw);
}

async function findOpenPullRequest(target: IssueUpdateTarget, branch: string): Promise<number | null> {
    const octokit = await getAuthenticatedOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls', {
        owner: target.repoOwner, repo: target.repoName, head: `${target.repoOwner}:${branch}`, state: 'open', per_page: 10 });
    return data.reduce<number | null>((latest, pull) => Math.max(latest ?? 0, pull.number), null);
}

/** Retries one retained drain, or drops it once it can no longer be owed. */
async function settleDrain(redis: UpdateStore, field: string, raw: string,
    options: { findPullRequest: typeof findOpenPullRequest; now: () => number }): Promise<void> {
    let drain: DrainObligation;
    try {
        drain = JSON.parse(raw) as DrainObligation;
    } catch {
        await releaseIfUnchanged(redis, ISSUE_UPDATE_DRAINS_KEY, field, raw);
        return;
    }
    const age = options.now() - drain.owedAt;
    // A drain retained before its PR opened stops being owed once no PR appeared on its branch.
    const lapsed = drain.pr === undefined ? !drain.branch || age > ISSUE_UPDATE_PENDING_DRAIN_SECONDS * 1000 : age > WEEK * 1000;
    // The sweep acts on a snapshot: release only that version, not a drain retained again since.
    if (lapsed) {
        await releaseIfUnchanged(redis, ISSUE_UPDATE_DRAINS_KEY, field, raw);
        return;
    }
    if (drain.publicationTaskId && !drain.pr) return; // A branch alone is not a PR receipt for this task.
    const pr = drain.pr ?? await options.findPullRequest(drain.target, drain.branch!);
    if (pr) await replayDrain(redis, field, raw, { ...drain, pr });
}

/**
 * Retries final drains and redirections a worker or intake could not complete
 * (for example a Redis or GitHub error, or a crash mid-way). Each drain is
 * released once its updates are retained, and each redirection only after its
 * notice is posted or its PR is found closed.
 * @returns the number of redirections settled in this pass.
 */
export async function settleIssueUpdateRedirects(redis: UpdateStore,
    options: { route?: IntakeDeps['routeToPullRequest']; canRoute?: () => Promise<boolean>; findPullRequest?: typeof findOpenPullRequest;
        now?: () => number; onError?: (field: string, error: Error) => void } = {}): Promise<number> {
    const { route, findPullRequest = findOpenPullRequest, now = Date.now, onError } = options;
    // An update this old is beyond the update store's own retention.
    const expired = (owedAt: number) => now() - owedAt > WEEK * 1000;
    for (const [field, raw] of Object.entries(await redis.hgetall(ISSUE_UPDATE_DRAINS_KEY) ?? {})) {
        try {
            await settleDrain(redis, field, raw, { findPullRequest, now });
        } catch (error) {
            onError?.(field, error as Error);
        }
    }
    let settled = 0;
    for (const [field, raw] of Object.entries(await redis.hgetall(ISSUE_UPDATE_REDIRECTS_KEY) ?? {})) {
        let obligation: RedirectObligation;
        try {
            obligation = JSON.parse(raw) as RedirectObligation;
        } catch {
            await releaseIfUnchanged(redis, ISSUE_UPDATE_REDIRECTS_KEY, field, raw);
            continue;
        }
        // Release only the expired version read here, not one retained again since.
        if (expired(obligation.owedAt)) {
            await releaseIfUnchanged(redis, ISSUE_UPDATE_REDIRECTS_KEY, field, raw);
            continue;
        }
        try {
            // Keep discovering opened PRs during a pause, but leave the notices owed.
            if (options.canRoute && !await options.canRoute()) break;
            // Retry the version read here without writing it: one retained
            // since the snapshot may be newer and must not be replaced.
            const result = await directIssueUpdateToPullRequest(redis, obligation.target,
                { pr: obligation.pr, update: obligation.update, route, retained: raw });
            if (result?.status !== 'ignored') settled++;
        } catch (error) {
            onError?.(field, error as Error);
        }
    }
    return settled;
}
