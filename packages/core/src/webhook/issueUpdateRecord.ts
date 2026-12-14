import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { IssueUpdate, IssueUpdateTarget } from './issueUpdates.js';
import { ISSUE_UPDATE_RETENTION_SECONDS as WEEK } from './issueUpdateHandoff.js';
type UpdateStore = Pick<Redis, 'eval' | 'get'>;

export const key = (scope: IssueUpdateTarget) => `issue-updates:v1:${scope.repoOwner.toLowerCase()}/${scope.repoName.toLowerCase()}#${scope.number}`;
// Record for every unfinished execution and atomically report any published PR.
// A sibling's PR must not hide the update from executions still running (a
// matrix dispatch); a worker publishes its pointer before its final drain, so
// each update is either drained by that worker or routed by intake.
// Pair one verified polling observation with one event, atomically. Do not
// collapse distinct webhook deliveries of A→B, B→A, A→B in the same second.
const RECORD = `local alias = KEYS[1] .. ':observed:' .. ARGV[4]
local first = redis.call('get', alias)
if first and ARGV[5] == 'poll' then return -1
elseif first == 'poll' then redis.call('set', alias, 'paired:' .. ARGV[5], 'EX', ARGV[3]); return -1
elseif first == 'paired:' .. ARGV[5] then return -1 end
redis.call('zadd', KEYS[1], 'NX', ARGV[1], ARGV[2]); redis.call('expire', KEYS[1], ARGV[3])
if not first then redis.call('set', alias, ARGV[5], 'EX', ARGV[3]) end
local pr = redis.call('get', KEYS[2]); if pr then return pr end; return 0`;

export function observationKey(update: IssueUpdate): string {
    if (update.kind === 'comment') return 'comment:' + update.commentId;
    return createHash('sha256').update(JSON.stringify([update.time, update.actor.toLowerCase(),
        normalizeIssueText(update.before ?? ''), normalizeIssueText(update.text)])).digest('hex');
}

export async function recordObservation(redis: UpdateStore, target: IssueUpdateTarget, update: IssueUpdate, polling: boolean) {
    return Number(await redis.eval(RECORD, 2, key(target), `${key(target)}:pr`, update.time, JSON.stringify(update), WEEK,
        observationKey(update), polling ? 'poll' : update.id));
}

/** The live poller, initial drain and interrupted drain replay must agree on
 * ordinary context, even when its journal record only arrives after the PR. */
export function needsIssueRedirect(appliedIds: readonly string[], contextCommentIds?: readonly number[]) {
    const applied = new Set(appliedIds);
    const context = new Set(contextCommentIds);
    return (update: IssueUpdate) => !applied.has(update.id)
        && (update.commentId === undefined || !context.has(update.commentId));
}

export function pollWatchKey(owner: string, repo: string, pr: number) {
    return `issue-updates:v1:published:${owner.toLowerCase()}/${repo.toLowerCase()}#${pr}`;
}

export async function publishedIssuePointer(redis: UpdateStore, target: IssueUpdateTarget) {
    return Number(await redis.get(`${key(target)}:pr`));
}
// Only ignore line-ending differences and blank lines at either end. Indentation
// and trailing spaces on content lines are Markdown (code blocks, hard breaks).
export function normalizeIssueText(value: string): string {
    const lines = value.replace(/\r\n?/g, '\n').split('\n');
    const blank = (line: string) => !line.trim();
    let start = 0, end = lines.length;
    while (start < end && blank(lines[start])) start++;
    while (end > start && blank(lines[end - 1])) end--;
    return lines.slice(start, end).join('\n');
}
