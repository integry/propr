import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchConditionalCommentPages } from '../src/polling/conditionalCommentPages.js';
import {
    COMMENT_POLL_RECONCILE_MS, COMMENT_POLL_OVERLAP_MS, commentPollPolicy, commentPollStateKey, pollRepositoryCommentChanges,
} from '../src/polling/repositoryCommentPolling.js';

const issueFeed = 'GET /repos/{owner}/{repo}/issues/comments';
const reviewFeed = 'GET /repos/{owner}/{repo}/pulls/comments';
const issueHistory = 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments';
const reviewHistory = 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments';
const epoch = Date.parse('2026-12-10T12:00:00Z');
const policy = commentPollPolicy(['!propr']);
const repository = { owner: 'Example', repo: 'Project' };

const pr = (number: number, ref = 'head') => ({ number, labels: [{ name: 'AI' }], head: { ref, sha: ref } });
const hint = (kind: 'issue' | 'review', number: number, updatedAt = epoch, id = number) => ({
    id, updated_at: new Date(updatedAt).toISOString(),
    [kind === 'issue' ? 'issue_url' : 'pull_request_url']: `https://api.github.example/api/v3/repos/example/project/${kind === 'issue' ? 'issues' : 'pulls'}/${number}`,
});

type ParametersOf<F> = F extends (o: infer O) => unknown ? O : never;
type Options = ParametersOf<typeof pollRepositoryCommentChanges<ReturnType<typeof pr>>>;

function fake() {
    const data = new Map<string, unknown[]>();
    const fail = new Map<string, number>();
    const requests: Array<{ route: string; args: Record<string, unknown> }> = [];
    const storage = new Map<string, string>();
    const get = async (key: string) => storage.get(key) ?? null;
    const evalState = async (_script: string, keys: number, key: string, expected: string, next: string, ttl: number) => {
        assert.equal(keys, 1);
        assert.equal(ttl, 7 * 86400);
        if ((await get(key) ?? '') !== expected) return 0;
        storage.set(key, next);
        return 1;
    };
    const request = (async (route: string, args: Record<string, unknown>) => {
        requests.push({ route, args });
        const status = fail.get(`${route}:${args.page}`);
        if (status) throw Object.assign(new Error('Synthetic upstream failure'), { status });
        let rows = data.get(route) ?? [];
        if (route === issueFeed || route === reviewFeed) {
            assert.equal(args.sort, 'updated');
            assert.equal(args.direction, 'asc');
            const cutoff = Date.parse(String(args.since));
            rows = rows.filter(row => typeof row !== 'object' || row === null || !('updated_at' in row) ||
                Date.parse(String(row.updated_at)) > cutoff);
        }
        const offset = (Number(args.page) - 1) * 100;
        return { data: rows.slice(offset, offset + 100), headers: { link: rows.length > offset + 100 ? '<https://other.invalid/>; rel="next"' : undefined } };
    }) as unknown as NonNullable<Options['request']>;
    const redis = { get, eval: evalState };
    const options: Options = {
        ...repository, request,
        redis: redis as unknown as Options['redis'],
        prs: [pr(1), pr(2), pr(3)], policy,
        logger: { debug: () => undefined, warn: () => undefined },
        inCooldown: () => false,
        process: async () => false,
    };
    const key = () => commentPollStateKey(repository.owner, repository.repo);
    return { data, fail, requests, storage, key, options, request, redis };
}

test('100 PRs: two repository comment reads instead of 200 conditional history requests when stable', async t => {
    const clock = t.mock.method(Date, 'now', () => epoch);
    const { data, requests, options, request } = fake();
    const seen: number[] = [];
    const client = { request, paginate: async <T>() => [] as T[] };
    const process: Options['process'] = async ({ number }) => {
        seen.push(number);
        await fetchConditionalCommentPages(client, issueHistory, { ...repository, issue_number: number, per_page: 100 });
        await fetchConditionalCommentPages(client, reviewHistory, { ...repository, pull_number: number, per_page: 100 });
        return false;
    };
    const prs = Array.from({ length: 100 }, (_, i) => pr(i + 1));
    await pollRepositoryCommentChanges({ ...options, prs, process });
    assert.equal(requests.length, 200);
    assert.equal(seen.length, 100);

    // Reconstruct the client options as a daemon would after a restart. Redis
    // metadata, rather than a warmed in-memory Octokit cache, is authoritative
    // only for what to revalidate, never for what to dispatch.
    clock.mock.mockImplementation(() => epoch + 60_000);
    requests.length = 0;
    seen.length = 0;
    await pollRepositoryCommentChanges({ ...options, prs, process });
    assert.deepEqual(requests.map(r => r.route), [issueFeed, reviewFeed]);
    assert.deepEqual(seen, []);

    // Only the two touched open PRs need their full conversation and inline
    // histories. An issue/closed PR and a duplicate hint add no history calls.
    clock.mock.mockImplementation(() => epoch + 90_000);
    data.set(issueFeed, [hint('issue', 7, epoch + 1_000), hint('issue', 1001, epoch + 1_000)]);
    data.set(reviewFeed, [hint('review', 7, epoch + 2_000), hint('review', 41, epoch + 3_000)]);
    requests.length = 0;
    await pollRepositoryCommentChanges({ ...options, prs, process });
    assert.deepEqual(seen, [7, 41]);
    assert.deepEqual(requests.map(r => r.route), [issueFeed, reviewFeed, issueHistory, reviewHistory, issueHistory, reviewHistory]);
});

test('restart/retry, deleted hints, changed PR metadata, reopen, policy change and scheduled full reconciliation', async t => {
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    const { data, requests, storage, key, options } = fake();
    let seen: number[] = [];
    let blocked = true;
    const process: Options['process'] = async ({ number }) => {
        seen.push(number);
        return blocked && number === 2;
    };

    await pollRepositoryCommentChanges({ ...options, process });
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual(JSON.parse(storage.get(key())!).retry, [2]);

    // No update hint is required to retry a paused / busy / unverified PR;
    // new and changed PRs reconcile once even with empty feeds.
    now += 1_000;
    seen = [];
    const prs = [pr(1, 'new-head'), pr(2), pr(4)];
    blocked = false;
    await pollRepositoryCommentChanges({ ...options, prs, process });
    assert.deepEqual(seen, [1, 2, 4]);
    assert.deepEqual(JSON.parse(storage.get(key())!).retry, []);

    // A deleted comment has no aggregate tombstone. No stale bodies are
    // dispatched; the spaced scan reconciles mutations not listed by GitHub.
    now = epoch + COMMENT_POLL_RECONCILE_MS;
    requests.length = 0;
    seen = [];
    data.set(issueFeed, []);
    await pollRepositoryCommentChanges({ ...options, prs, process });
    assert.equal(requests.length, 0);
    assert.deepEqual(seen, [1, 2, 4]);

    now += 1_000;
    seen = [];
    await pollRepositoryCommentChanges({ ...options, prs: [], process });
    assert.deepEqual(JSON.parse(storage.get(key())!).open, {});
    await pollRepositoryCommentChanges({ ...options, prs: [pr(2)], process });
    assert.deepEqual(seen, [2]);

    now += 1_000;
    seen = [];
    await pollRepositoryCommentChanges({ ...options, policy: commentPollPolicy(['new']), process });
    assert.deepEqual(seen, [1, 2, 3]);
});

test('later page failures, denied access and cooldown leave the old cursor intact; both channels and ties replay safely', async t => {
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    const { data, options, key, storage, requests, fail } = fake();
    const seen: number[] = [];
    const process: Options['process'] = async ({ number }) => { seen.push(number); return false; };
    await pollRepositoryCommentChanges({ ...options, process });
    const initial = storage.get(key());
    seen.length = 0;
    now += 60_000;

    const boundary = epoch - COMMENT_POLL_OVERLAP_MS + 1_000;
    data.set(issueFeed, [...Array.from({ length: 100 }, (_, i) => hint('issue', i + 10, boundary)), hint('issue', 2, boundary, 500)]);
    data.set(reviewFeed, [hint('review', 3, boundary, 500)]);
    for (const status of [503, 429, 403, 422]) {
        fail.set(`${issueFeed}:2`, status);
        // Feed-only errors defer this selection without aborting unrelated recovery.
        await pollRepositoryCommentChanges({ ...options, process });
        assert.equal(storage.get(key()), initial);
        assert.deepEqual(seen, []);
    }
    fail.clear();
    assert.deepEqual(requests.map(r => r.route), Array.from({ length: 8 }, () => issueFeed));
    assert.deepEqual(requests.slice(0, 2).map(r => r.args.page), [1, 2]);
    assert.equal(requests[0].args.since, new Date(epoch - COMMENT_POLL_OVERLAP_MS).toISOString().replace('.000Z', 'Z'));

    requests.length = 0;
    await pollRepositoryCommentChanges({ ...options, process, inCooldown: () => requests.length === 1 });
    assert.equal(storage.get(key()), initial);
    assert.deepEqual(seen, []);

    requests.length = 0;
    await pollRepositoryCommentChanges({ ...options, process });
    assert.deepEqual(requests.map(r => r.route), [issueFeed, issueFeed, reviewFeed]);
    assert.deepEqual(seen, [2, 3]);
    assert.equal(JSON.parse(storage.get(key())!).since, now);
});

test('indeterminate history reconciliation cannot commit cursor; unsupported feed falls back under existing credentials', async t => {
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    const { options, key, storage, fail, requests, data } = fake();
    await pollRepositoryCommentChanges(options);
    const initial = storage.get(key());
    const seen: number[] = [];
    now += 60_000;
    data.set(reviewFeed, [hint('review', 1)]);
    await assert.rejects(pollRepositoryCommentChanges({ ...options, process: async () => { throw new Error('incomplete history'); } }), /incomplete history/);
    assert.equal(storage.get(key()), initial);

    fail.set(`${reviewFeed}:1`, 404);
    const process: Options['process'] = async ({ number }) => { seen.push(number); return false; };
    await pollRepositoryCommentChanges({ ...options, process });
    assert.deepEqual(seen, [1, 2, 3]);
    assert.equal(JSON.parse(storage.get(key())!).fullModeUntil, now + COMMENT_POLL_RECONCILE_MS);
    now += 1_000;
    requests.length = 0;
    await pollRepositoryCommentChanges({ ...options, process });
    assert.equal(requests.length, 0);
    assert.deepEqual(seen, [1, 2, 3, 1, 2, 3]);
});

test('partial/malformed feed and invalid state recover through a full authenticated baseline', async t => {
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    const { options, data, key, storage } = fake();
    const seen: number[] = [];
    const process: Options['process'] = async ({ number }) => { seen.push(number); return false; };
    storage.set(key(), '{"since":0}');
    await pollRepositoryCommentChanges({ ...options, process });
    assert.deepEqual(seen, [1, 2, 3]);
    now += 60_000;
    const wrongRepository = { ...hint('issue', 2), issue_url: 'https://api.github.example/repos/other/project/issues/2' };
    data.set(issueFeed, [wrongRepository]);
    seen.length = 0;
    await pollRepositoryCommentChanges({ ...options, process });
    assert.deepEqual(seen, [1, 2, 3]);
});

test('an older overlapping reader cannot overwrite a newer checkpoint, and Redis eviction takes a cold path', async t => {
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    const { options, key, storage } = fake();
    let start!: () => void;
    let resume!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const resumeWork = new Promise<void>(resolve => { resume = resolve; });
    const old = pollRepositoryCommentChanges({ ...options, process: async ({ number }) => {
        if (number === 1) { start(); await resumeWork; }
        return true;
    } });
    await started;
    now += 60_000;
    await pollRepositoryCommentChanges(options);
    resume();
    await old;
    const newest = JSON.parse(storage.get(key())!);
    assert.equal(newest.since, now);
    assert.deepEqual(newest.retry, []);

    storage.delete(key());
    const seen: number[] = [];
    await pollRepositoryCommentChanges({ ...options, process: async ({ number }) => { seen.push(number); return false; } });
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual(JSON.parse(storage.get(key())!).retry, []);
});

test('scopes metadata to repository and installation, without credentials or comment bodies in Redis', async t => {
    t.mock.method(Date, 'now', () => epoch);
    const { options, key, storage } = fake();
    const first = key();
    const before = process.env.GH_INSTALLATION_ID;
    try {
        process.env.GH_INSTALLATION_ID = '456';
        assert.notEqual(key(), first);
        assert.notEqual(key(), commentPollStateKey('another', repository.repo));
        assert.equal(key(), commentPollStateKey('example', 'project'));
        assert.ok(!key().includes('456:'));
        await pollRepositoryCommentChanges(options);
        assert.deepEqual(Object.keys(JSON.parse(storage.get(key())!)).sort(), ['fullModeUntil', 'lastFull', 'open', 'policy', 'retry', 'since']);
    } finally {
        if (before === undefined) delete process.env.GH_INSTALLATION_ID;
        else process.env.GH_INSTALLATION_ID = before;
    }
});
