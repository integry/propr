import { createHash } from 'node:crypto';
import type { IssueCommentEvent, IssuesEvent } from '@octokit/webhooks-types';
import type { Redis } from 'ioredis';
import { loadFollowupIgnoreKeywords, loadPrimaryProcessingLabels } from '../config/configManager.js';
import { getBotUsername } from '../daemon/configLoader.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { githubWritePermission } from '../plugins/pluginCommands.js';
import { checkCommentIgnore, filterCommentByAuthor } from '../utils/commentFilters.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';

export type IssueUpdateTarget = { repoOwner: string; repoName: string; number: number };
export type IssueUpdate = {
    kind: 'body' | 'comment'; actor: string; time: number; text: string;
    before?: string; commentId?: number; id: string;
};
type UpdateStore = Pick<Redis, 'eval' | 'zrangebyscore' | 'get' | 'set' | 'del'>;
type IssueEvent = IssueCommentEvent | IssuesEvent;
const WEEK = 7 * 24 * 60 * 60;
const key = (scope: IssueUpdateTarget) => `issue-updates:v1:${scope.repoOwner.toLowerCase()}/${scope.repoName.toLowerCase()}#${scope.number}`;
// Atomically choose whether to record for the worker or route to the PR.
// This closes the race between the worker's publication pointer and final drain.
const RECORD = `local pr = redis.call('get', KEYS[2]); if pr then return pr end
redis.call('zadd', KEYS[1], 'NX', ARGV[1], ARGV[2]); redis.call('expire', KEYS[1], ARGV[3]); return 0`;
const CLEAR_PR = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end; return 0`;

// Only ignore changes to spacing outside the text (e.g. line endings and blank
// lines at either end); whitespace within Markdown code can change its meaning.
function normalized(value: string) { return value.replace(/\r\n/g, '\n').trim(); }

export function identifyIssueUpdate(payload: IssueEvent): IssueUpdate | null {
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
        update = { kind: 'body', actor: sender.login, time: Date.parse(issue.updated_at), before, text };
    } else return null;
    if (!Number.isFinite(update.time)) return null;
    const id = createHash('sha256').update(JSON.stringify(update)).digest('hex');
    return { ...update, id };
}

export async function readIssueUpdates(redis: UpdateStore, target: IssueUpdateTarget, since: number): Promise<IssueUpdate[]> {
    const rows = await redis.zrangebyscore(key(target), since, '+inf');
    return rows.map(row => JSON.parse(row) as IssueUpdate);
}

export async function recordIssueUpdatePullRequest(redis: UpdateStore, target: IssueUpdateTarget, number: number): Promise<void> {
    // A new task may supersede an earlier, closed PR; its pointer must win.
    await redis.set(`${key(target)}:pr`, String(number));
}

interface IntakeDeps {
    redis: UpdateStore;
    triggers?: () => Promise<string[]>;
    ignored?: () => Promise<string[]>;
    mayWrite?: typeof githubWritePermission;
    authorAllowed?: (actor: string, type: string, correlationId: string) => boolean;
    routeToPullRequest?: (target: IssueUpdateTarget, pr: number, update: IssueUpdate) => Promise<boolean>;
}

async function routeToPullRequest(target: IssueUpdateTarget, pr: number, update: IssueUpdate): Promise<boolean> {
    const octokit = await getAuthenticatedOctokit();
    const refs = { owner: target.repoOwner, repo: target.repoName };
    try {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { ...refs, pull_number: pr });
        if (data.state !== 'open') return false;
    } catch (error) {
        if ((error as { status?: number }).status === 404) return false;
        throw error;
    }
    await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...refs, issue_number: target.number,
        body: `The implementation now has a pull request (#${pr}). Please post this issue update there so it can be picked up as a follow-up.\n\n<!-- propr-issue-update:${update.id} -->` });
    return true;
}

function isHumanActor(update: IssueUpdate, actorType: string): boolean {
    const actor = update.actor.toLowerCase();
    return actorType === 'User' && !actor.includes('[bot]') && actor !== getBotUsername()?.toLowerCase();
}

async function rejectUnauthorizedUpdate(update: IssueUpdate, target: IssueUpdateTarget, context: { actorType: string; correlationId: string },
    deps: IntakeDeps): Promise<DeliveryDisposition | null> {
    const { actorType, correlationId } = context;
    const authorAllowed = deps.authorAllowed ?? ((actor, type, id) => !filterCommentByAuthor(actor, type, id).shouldFilter);
    if (!authorAllowed(update.actor, actorType, correlationId)) return { status: 'ignored', reason: 'filtered_author' };
    if (checkCommentIgnore(update.text, await (deps.ignored ?? loadFollowupIgnoreKeywords)(), correlationId).shouldIgnore) return { status: 'ignored', reason: 'ignore_keyword' };
    if (!await (deps.mayWrite ?? githubWritePermission)(`${target.repoOwner}/${target.repoName}`, update.actor)) return { status: 'ignored', reason: 'filtered_author' };
    return null;
}

/** Never grant a new actor write access just because an issue already has a trigger. */
export async function processIssueUpdate(payload: IssueEvent, correlationId: string, deps: IntakeDeps): Promise<DeliveryDisposition | null> {
    const update = identifyIssueUpdate(payload);
    if (!update) return null;
    const { issue, repository, sender } = payload;
    const target = { repoOwner: repository.owner.login, repoName: repository.name, number: issue.number };
    const actorType = sender?.type ?? '';
    if (!isHumanActor(update, actorType)) return null;
    const pr = Number(await deps.redis.get(`${key(target)}:pr`));
    const labels = (issue.labels ?? []).map(label => label.name);
    const active = async () => (await (deps.triggers ?? loadPrimaryProcessingLabels)()).some(label =>
        labels.includes(label) && !labels.includes(`${label}-done`) && !labels.includes(`${label}-cancelled`));
    if (!pr && !await active()) return null;
    const rejected = await rejectUnauthorizedUpdate(update, target, { actorType, correlationId }, deps);
    if (rejected) return rejected;
    const route = async (number: number) => {
        const result = await directIssueUpdateToPullRequest(deps.redis, target, { pr: number, update, route: deps.routeToPullRequest });
        if (!result) await deps.redis.eval(CLEAR_PR, 1, `${key(target)}:pr`, String(number));
        return result;
    };
    if (pr) {
        const routed = await route(pr);
        if (routed) return routed;
        if (!await active()) return null;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
        const opened = Number(await deps.redis.eval(RECORD, 2, key(target), `${key(target)}:pr`, update.time, JSON.stringify(update), WEEK));
        if (!opened) return { status: 'accepted', billing: { seatConsumed: false } };
        const routed = await route(opened);
        if (routed) return routed;
    }
    throw new Error('Issue update PR changed during intake; retry delivery');
}

export async function directIssueUpdateToPullRequest(redis: UpdateStore, target: IssueUpdateTarget,
    notice: { pr: number; update: IssueUpdate; route?: IntakeDeps['routeToPullRequest'] }): Promise<DeliveryDisposition | null> {
    const { pr, update, route = routeToPullRequest } = notice;
    const claim = `${key(target)}:notice:${update.id}`;
    if (await redis.set(claim, '1', 'EX', WEEK, 'NX') !== 'OK') return { status: 'ignored', reason: 'duplicate_delivery' };
    try {
        if (await route(target, pr, update)) return { status: 'accepted', billing: { seatConsumed: false } };
    } catch (error) {
        await redis.del(claim);
        throw error;
    }
    await redis.del(claim);
    return null;
}
