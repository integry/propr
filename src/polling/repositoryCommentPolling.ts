import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { fetchConditionalCommentPages } from './conditionalCommentPages.js';

type Request = NonNullable<Parameters<typeof fetchConditionalCommentPages>[0]['request']>;
type Feed = 'issue' | 'review';
type FeedRoute = 'GET /repos/{owner}/{repo}/issues/comments' | 'GET /repos/{owner}/{repo}/pulls/comments';
const ROUTES: ReadonlyArray<readonly [Feed, FeedRoute]> = [
    ['issue', 'GET /repos/{owner}/{repo}/issues/comments'],
    ['review', 'GET /repos/{owner}/{repo}/pulls/comments'],
];

export const COMMENT_POLL_OVERLAP_MS = 2 * 60_000;
export const COMMENT_POLL_RECONCILE_MS = 15 * 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const MAX_OPEN_PRS = 5000;
const MAX_STATE_BYTES = 512 * 1024;
const STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
const AUTHORIZATION_SCOPE_FIELDS = ['GH_AUTH_MODE', 'GH_APP_ID', 'GH_INSTALLATION_ID', 'PROPR_INSTANCE_ID', 'PROPR_GH_RELAY_URL'] as const;

export interface CommentPollPR {
    number: number;
    updated_at?: string;
    labels: ReadonlyArray<{ name: string }>;
    head: { ref: string; sha?: string };
}

interface PollState {
    since: number;
    lastFull: number;
    fullModeUntil: number;
    policy: string;
    open: Record<string, string>;
    retry: number[];
}

type PollMode = 'incremental' | 'full' | 'fallback';
type Logger = {
    debug(fields: object, message: string): void;
    warn(fields: object, message: string): void;
};

interface PollOptions<T extends CommentPollPR> {
    request?: Request;
    redis: Pick<Redis, 'get' | 'eval'>;
    owner: string;
    repo: string;
    prs: readonly T[];
    /** A hash of the current routing policy; only hashes are persisted. */
    policy: string;
    logger: Logger;
    inCooldown(): boolean;
    /** true keeps the PR in the next pass even if GitHub reports no change. */
    process(pr: T): Promise<boolean>;
}

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function commentPollPolicy(values: unknown): string {
    return digest(values);
}

export function commentPollStateKey(owner: string, repo: string): string {
    // Separate the metadata of different installations/relays sharing Redis.
    // A configured relay credential can distinguish installations without an
    // explicit GH_INSTALLATION_ID. Only its deployment-scope digest is stored.
    const scope = digest([...AUTHORIZATION_SCOPE_FIELDS.map(key => process.env[key]), process.env.PROPR_GH_RELAY_TOKEN]);
    return `pr-comment-incremental:v1:${scope}:${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function fingerprint(pr: CommentPollPR): string {
    return digest([pr.updated_at, pr.head.ref, pr.head.sha, (pr.labels ?? []).map(label => label.name).sort()]);
}

function isTime(value: unknown): value is number {
    return Number.isSafeInteger(value) && Number(value) > 0;
}

function isPrNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isDigest(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validStateTimes(state: Partial<PollState>, now: number): boolean {
    return isTime(state.since) && state.since <= now && isTime(state.lastFull) && state.lastFull <= state.since &&
        (state.fullModeUntil === 0 || (isTime(state.fullModeUntil) && state.fullModeUntil <= now + COMMENT_POLL_RECONCILE_MS));
}

function validOpenPrs(open: unknown): boolean {
    if (!open || typeof open !== 'object' || Array.isArray(open)) return false;
    const entries = Object.entries(open);
    return entries.length <= MAX_OPEN_PRS && entries.every(([number, value]) =>
        isPrNumber(Number(number)) && String(Number(number)) === number && isDigest(value));
}

function parseState(raw: string | null, now: number): PollState | undefined {
    if (!raw || Buffer.byteLength(raw) > MAX_STATE_BYTES) return;
    try {
        const state = JSON.parse(raw) as Partial<PollState> | null;
        if (!state || !validStateTimes(state, now) || !isDigest(state.policy) || !validOpenPrs(state.open) ||
            !Array.isArray(state.retry) || state.retry.length > MAX_OPEN_PRS || !state.retry.every(isPrNumber)) return;
        return state as PollState;
    } catch {
        return;
    }
}

const WRITE_IF_UNCHANGED = `
local prior = redis.call('GET', KEYS[1]) or ''
if prior ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

interface FeedPage {
    data: unknown;
    headers: { link?: string };
}

class UnusableCommentFeed extends Error {}

function prNumberFromFeedRow(row: unknown, channel: Feed, owner: string, repo: string): number {
    if (typeof row !== 'object' || row === null) throw new UnusableCommentFeed();
    const item = row as { id?: unknown; issue_url?: unknown; pull_request_url?: unknown; updated_at?: unknown };
    const source = channel === 'issue' ? item.issue_url : item.pull_request_url;
    if (!isPrNumber(item.id) || typeof source !== 'string' ||
        typeof item.updated_at !== 'string' || !Number.isFinite(Date.parse(item.updated_at))) throw new UnusableCommentFeed();
    // Read a path segment only. Track neither bodies nor external URLs and never
    // follow a Link header target or a comment-supplied URL.
    let path: string;
    try { path = new URL(source).pathname; } catch { throw new UnusableCommentFeed(); }
    const match = /\/repos\/([^/]+)\/([^/]+)\/(issues|pulls)\/([1-9]\d*)$/i.exec(path);
    if (!match || match[1].toLowerCase() !== owner.toLowerCase() || match[2].toLowerCase() !== repo.toLowerCase()
        || match[3] !== (channel === 'issue' ? 'issues' : 'pulls') || !isPrNumber(Number(match[4]))) throw new UnusableCommentFeed();
    return Number(match[4]);
}

async function collectCommentHints<T extends CommentPollPR>(o: PollOptions<T> & { request: Request }, since: string) {
    const { request, owner, repo, inCooldown } = o;
    const changed = new Set<number>();
    let pages = 0;
    for (const [channel, route] of ROUTES) {
        for (let page = 1; ; page++) {
            if (inCooldown()) return;
            const result: FeedPage = await request(route, { owner, repo, since, page, per_page: PAGE_SIZE, sort: 'updated', direction: 'asc' });
            pages++;
            if (!Array.isArray(result.data) || result.data.length > PAGE_SIZE) throw new UnusableCommentFeed();
            for (const row of result.data) changed.add(prNumberFromFeedRow(row, channel, owner, repo));
            if (!/;\s*rel="next"/.test(result.headers.link ?? '')) break;
            if (page === MAX_PAGES) throw new UnusableCommentFeed();
        }
    }
    return { changed, pages };
}

function usableFallback(error: unknown): boolean {
    if (error instanceof UnusableCommentFeed) return true;
    const status = (error as { status?: number } | null)?.status;
    // Hosted and compatible servers can differ. These statuses indicate that
    // the aggregate operation cannot be used; per-PR reads remain authenticated.
    // Permission errors, throttling and transient failures never trigger a burst.
    // GitHub documents 422 as both validation failure and an anti-spam
    // response, so never amplify it into a full repository scan.
    return status === 404 || status === 405 || status === 501;
}

async function pollSelected<T extends CommentPollPR>(o: PollOptions<T>, selected: ReadonlySet<number> | null): Promise<number[] | undefined> {
    const retry: number[] = [];
    for (const pr of o.prs) {
        if (o.inCooldown()) return;
        if ((!selected || selected.has(pr.number)) && await o.process(pr)) retry.push(pr.number);
    }
    return retry;
}

async function readState<T extends CommentPollPR>(o: PollOptions<T>, key: string, now: number) {
    try {
        const raw = await o.redis.get(key);
        return { raw, state: parseState(raw, now) };
    } catch {
        o.logger.warn({ repository: `${o.owner}/${o.repo}` }, 'Incremental PR comment state unavailable; using conditional reconciliation');
        return;
    }
}

type PollSelection = {
    mode: PollMode;
    selected: Set<number> | null;
    feedPages: number;
    fullModeUntil: number;
};

async function planPoll<T extends CommentPollPR>(
    o: PollOptions<T> & { request: Request }, state: PollState | undefined, now: number, open: PollState['open'],
): Promise<PollSelection | undefined> {
    const fullModeUntil = state?.fullModeUntil ?? 0;
    const full: PollSelection = { mode: fullModeUntil > now ? 'fallback' : 'full', selected: null, feedPages: 0, fullModeUntil };
    if (full.mode === 'fallback' || !o.prs.length || state?.policy !== o.policy || now - state.lastFull >= COMMENT_POLL_RECONCILE_MS) return full;
    try {
        // Advance from the time the scan started, not GitHub item times. A
        // newer row cannot jump ahead of concurrent arrivals.
        const since = new Date(Math.max(0, state.since - COMMENT_POLL_OVERLAP_MS)).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const hints = await collectCommentHints(o, since);
        if (!hints) return;
        const selected = new Set([...state.retry, ...hints.changed]);
        for (const pr of o.prs) if (state.open[pr.number] !== open[pr.number]) selected.add(pr.number);
        return { mode: 'incremental', selected, feedPages: hints.pages, fullModeUntil };
    } catch (error) {
        if (o.inCooldown()) return;
        if (usableFallback(error)) {
            return { ...full, mode: 'fallback', fullModeUntil: now + COMMENT_POLL_RECONCILE_MS };
        }
        // Only comment discovery is deferred. Do not select any history,
        // advance the checkpoint, or interfere with independent recovery.
        const status = (error as { status?: number } | null)?.status;
        o.logger.warn({ repository: `${o.owner}/${o.repo}`, status },
            'Repository PR comment feed unavailable; retaining the old checkpoint');
        return;
    }
}

async function writeState<T extends CommentPollPR>(o: PollOptions<T>, key: string, raw: string | null, state: PollState): Promise<void> {
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized) > MAX_STATE_BYTES) return;
    try {
        await o.redis.eval(WRITE_IF_UNCHANGED, 1, key, raw ?? '', serialized, STATE_TTL_SECONDS);
    } catch {
        o.logger.warn({ repository: `${o.owner}/${o.repo}` }, 'Could not save incremental PR comment state; retaining the old checkpoint');
    }
}

/** Repo feeds select work; per-PR reconciliation remains the sole intake authority. */
export async function pollRepositoryCommentChanges<T extends CommentPollPR>(o: PollOptions<T>): Promise<void> {
    if (!o.request || typeof o.redis.eval !== 'function' || o.prs.length > MAX_OPEN_PRS) {
        await pollSelected(o, null);
        return;
    }
    const now = Date.now();
    const key = commentPollStateKey(o.owner, o.repo);
    const loaded = await readState(o, key, now);
    if (!loaded) {
        await pollSelected(o, null);
        return;
    }
    const { state, raw } = loaded;
    const open = Object.fromEntries(o.prs.map(pr => [pr.number, fingerprint(pr)]));
    const plan = await planPoll({ ...o, request: o.request }, state, now, open);
    if (!plan) return;
    const { mode, selected, fullModeUntil, feedPages } = plan;
    const retry = await pollSelected(o, selected);
    // Nothing advances on a failed or interrupted scan, or if a stale
    // writer races newer persisted state. Per-PR deferrals remain scheduled.
    if (!retry || o.inCooldown()) return;
    await writeState(o, key, raw, { since: now, lastFull: selected && state ? state.lastFull : now, fullModeUntil, policy: o.policy, open, retry });
    o.logger.debug({
        repository: `${o.owner}/${o.repo}`, mode, feedPages,
        reconciledPRs: selected ? o.prs.filter(pr => selected.has(pr.number)).length : o.prs.length,
        deferredPRs: retry.length,
    }, 'Reconciled PR comment polling');
}
