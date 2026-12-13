import { githubWritePermission, resolveCommentPluginCommand } from '../plugins/pluginCommands.js';
import { createHash } from 'node:crypto';
import type { PaginatedOctokitInstance } from '../auth/githubAuth.js';
import { ISSUE_UPDATE_RETENTION_SECONDS } from './issueUpdateHandoff.js';
import { key, pollWatchKey, publishedIssuePointer, observationKey, recordObservation } from './issueUpdateRecord.js';
import { directIssueUpdateToPullRequest, isAuthorizedIssueUpdate, normalizeIssueText, readIssueUpdates,
    type IssueUpdate, type IssueUpdateTarget } from './issueUpdates.js';

// Only tasks with a saved boundary are queried. No synthetic webhook payloads:
// GitHub's updatedAt is not proof of who edited an issue, nor is the issue author.
const QUERY = `query PollLateIssueUpdates($owner:String!, $repo:String!, $number:Int!, $since:DateTime!, $cursor:String) {
  repository(owner:$owner, name:$repo) {
    issue(number:$number) {
      state body lastEditedAt editor { __typename login }
      userContentEdits(first:50) { totalCount nodes { editedAt deletedAt editor { __typename login } } }
      timelineItems(first:50, after:$cursor, since:$since, itemTypes:[ISSUE_COMMENT]) {
        pageInfo { endCursor hasNextPage }
        nodes { ... on IssueComment { fullDatabaseId createdAt lastEditedAt body author { __typename login } } }
      }
    }
  }
}`;
type Actor = { __typename: string; login: string } | null;
type Edit = { editedAt: string; deletedAt: string | null; editor: Actor };
type Comment = { fullDatabaseId: string | number; createdAt: string; lastEditedAt: string | null; body: string; author: Actor };
type Snapshot = {
    state: string; body: string; editor: Actor; lastEditedAt: string | null;
    userContentEdits: { totalCount: number; nodes: (Edit | null)[] } | null;
    timelineItems: { pageInfo: { endCursor: string | null; hasNextPage: boolean }; nodes: (Comment | null)[] };
};
type Response = { repository: { issue: Snapshot | null } | null };
export type PollIssueBoundary = { since: number; body: string | null; retryCommentId?: number };
type PollOptions = {
    github: Pick<PaginatedOctokitInstance, 'graphql'>;
    redis: Parameters<typeof readIssueUpdates>[0];
    correlationId: string;
    report: (reason: string) => void | Promise<void>;
    authorization?: Parameters<typeof isAuthorizedIssueUpdate>[3];
};
type Candidate = Omit<IssueUpdate, 'id'>;

function commentCandidate(comment: Comment, boundary: PollIssueBoundary): Candidate | undefined {
    const commentId = Number(comment.fullDatabaseId);
    const time = Date.parse(comment.createdAt);
    // A snapshot of edited text is not the original comment. Even a
    // same-second edit may have been made by someone other than its author.
    if (!Number.isSafeInteger(commentId) || commentId <= 0 || !Number.isFinite(time)
        || time < boundary.since || commentId === boundary.retryCommentId || comment.lastEditedAt !== null
        || comment.author?.__typename !== 'User' || !normalizeIssueText(comment.body)) return;
    return { kind: 'comment', actor: comment.author.login, time, text: comment.body, commentId };
}

function completeHistory(history: Snapshot['userContentEdits']): history is NonNullable<Snapshot['userContentEdits']> {
    return !!history && history.nodes.length === history.totalCount
        && history.nodes.every(edit => edit && Number.isFinite(Date.parse(edit.editedAt)));
}

function verifiedTransition(edits: Edit[], prior: IssueUpdate | undefined, time: number, login: string) {
    // At a prior accepted revision, require exactly one edit at its timestamp.
    // At the initial snapshot a tie cannot be placed on either side of intake.
    if (edits.length !== (prior ? 2 : 1)) return false;
    if (prior && !edits.some(edit => Date.parse(edit.editedAt) === prior.time && edit.editor?.login === prior.actor)) return false;
    const latest = edits.find(edit => Date.parse(edit.editedAt) === time);
    return latest?.deletedAt === null && latest.editor?.__typename === 'User' && latest.editor.login === login;
}

// Only a single demonstrable transition can be attributed to the last editor.
// In particular, never turn several authors' changes into one approved diff.
function bodyCandidate(issue: Snapshot, boundary: PollIssueBoundary, stored: IssueUpdate[]): Candidate | null | undefined {
    const prior = stored.filter(update => update.kind === 'body').at(-1);
    const before = prior?.text ?? boundary.body ?? '';
    if (normalizeIssueText(before) === normalizeIssueText(issue.body)) return;
    const history = issue.userContentEdits;
    const after = prior?.time ?? boundary.since;
    const time = Date.parse(issue.lastEditedAt ?? '');
    if (!completeHistory(history) || !Number.isFinite(time) || time <= after
        || issue.editor?.__typename !== 'User') return null;
    const edits = history.nodes.filter((edit): edit is Edit => !!edit && Date.parse(edit.editedAt) >= after);
    if (!verifiedTransition(edits, prior, time, issue.editor.login)) return null;
    return { kind: 'body', actor: issue.editor.login, time, before, text: issue.body };
}

async function observe(target: IssueUpdateTarget, candidate: Candidate, options: PollOptions, seen: Set<string>) {
    const update = { ...candidate, id: createHash('sha256').update(JSON.stringify(candidate)).digest('hex') };
    const identity = observationKey(update);
    if (seen.has(identity)) return;
    // Match the webhook's command precedence, including while paused. Resolution
    // alone does not deliver a handler, issue a grant or start another task.
    if (update.kind === 'comment' && (await resolveCommentPluginCommand({ body: update.text, repository: `${target.repoOwner}/${target.repoName}`,
        target: 'issue', author: update.actor, number: target.number })).status !== 'none') return;
    if (!await isAuthorizedIssueUpdate(target, update, { actorType: 'User', correlationId: options.correlationId }, options.authorization)) return;
    await recordObservation(options.redis, target, update, true);
    seen.add(identity);
}

// Permission checks are shared only within this pass, never between runs,
// repositories, permission changes or retries of an interrupted page.
function withPermissionCache(options: PollOptions): PollOptions {
    const lookup = options.authorization?.mayWrite ?? githubWritePermission;
    const permissions = new Map<string, boolean>();
    return { ...options, authorization: { ...options.authorization, mayWrite: async (repository, login) => {
        const actor = login.toLowerCase();
        const cached = permissions.get(actor);
        if (cached !== undefined) return cached;
        const allowed = await lookup(repository, login);
        permissions.set(actor, allowed);
        return allowed;
    } } };
}

/** Reconcile only; no trigger parsing, task admission, lease or dispatch. */
export async function pollIssueUpdates(target: IssueUpdateTarget, boundary: PollIssueBoundary, options: PollOptions): Promise<void> {
    const { github, redis, report } = options;
    const pass = withPermissionCache(options);
    const stored = await readIssueUpdates(redis, target, boundary.since);
    const seen = new Set(stored.map(observationKey));
    const cursorKey = `${key(target)}:poll:${boundary.since}`;
    const since = new Date(boundary.since - 1000).toISOString();
    let cursor = await redis.get(cursorKey);
    for (let page = 0; page < 3; page++) {
        const response: Response = await github.graphql<Response>(QUERY, { owner: target.repoOwner, repo: target.repoName, number: target.number, since, cursor });
        const issue = response.repository?.issue;
        if (!issue || issue.state !== 'OPEN') return;
        if (page === 0) {
            const edit = bodyCandidate(issue, boundary, stored);
            if (edit === null) await report('could not verify the body edit author or revision order');
            else if (edit) await observe(target, edit, pass, seen);
        }
        for (const comment of issue.timelineItems.nodes) {
            const candidate = comment && commentCandidate(comment, boundary);
            if (candidate) await observe(target, candidate, pass, seen);
        }
        const { hasNextPage, endCursor } = issue.timelineItems.pageInfo;
        if (!hasNextPage) {
            // Revisit the final page for same-second arrivals. No cursor is
            // advanced before all eligible records on its page have persisted.
            return;
        }
        if (!endCursor || endCursor === cursor) throw new Error('Invalid issue comment pagination');
        cursor = endCursor;
        await redis.set(cursorKey, cursor, 'EX', ISSUE_UPDATE_RETENTION_SECONDS);
    }
    await report('more comments remain for the next polling checkpoint');
}

// Called only for a PR still open in the repository's existing polling pass.
// The ordinary retained redirect sweep owns the notice, including during a pause.
export async function pollPublishedIssueUpdates(repo: { owner: string; repo: string }, pr: number, options: PollOptions) {
    const { redis } = options;
    const watch = pollWatchKey(repo.owner, repo.repo, pr);
    const raw = await redis.get(watch);
    if (!raw || !await redis.set(watch + ':cooldown', '1', 'EX', 120, 'NX')) return;
    const boundary = JSON.parse(raw) as PollIssueBoundary & { number: number; applied: string[]; contextCommentIds?: number[] };
    const target = { repoOwner: repo.owner, repoName: repo.repo, number: boundary.number };
    if (await publishedIssuePointer(redis, target) !== pr) return;
    await pollIssueUpdates(target, boundary, options);
    const applied = new Set(boundary.applied);
    const contextComments = new Set(boundary.contextCommentIds);
    for (const update of await readIssueUpdates(redis, target, boundary.since)) {
        if (applied.has(update.id) || (update.commentId !== undefined && contextComments.has(update.commentId))) continue;
        if (await publishedIssuePointer(redis, target) !== pr) return;
        const sent = `${key(target)}:notice:${update.id}`;
        if (!await redis.get(sent)) await directIssueUpdateToPullRequest(redis, target, { pr, update, defer: true });
    }
}
