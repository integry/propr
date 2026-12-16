import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchConditionalCommentPages } from '../src/polling/conditionalCommentPages.js';

const issue = 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments';
const inline = 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments';
type Route = typeof issue | typeof inline;
type Row = { id: number; body: string };
type Options = { owner: string; repo: string; per_page: number } &
    ({ issue_number: number; pull_number?: never } | { pull_number: number; issue_number?: never });
type RequestOptions = Options & { page: number; headers?: Record<string, string> };

const rows = (...ids: number[]): Row[] => ids.map(id => ({ id, body: `comment-${id}` }));
const options = (number = 1): Options => ({ owner: 'Example', repo: 'Project', issue_number: number, per_page: 2 });
const read = (client: Parameters<typeof fetchConditionalCommentPages>[0], route = issue as Route, opts = options()) =>
    fetchConditionalCommentPages<Row>(client, route, opts);

function fake() {
    const responses = new Map<string, Row[]>();
    const fail = new Map<string, number>();
    const counts = { requests: 0, downloaded: 0, unchanged: 0, rows: 0 };
    const key = (route: Route, opts: Options) => JSON.stringify([route, opts.owner, opts.repo, opts.issue_number ?? opts.pull_number]);
    const client = {
        paginate: () => { throw Error('Must use conditional API'); },
        request: (async (route: Route, opts: RequestOptions) => {
            counts.requests++;
            const resource = key(route, opts);
            const status = fail.get(`${resource}:${opts.page}`);
            if (status) throw Object.assign(new Error('GitHub unavailable'), { status });
            const all = responses.get(resource) ?? [];
            const data = all.slice((opts.page - 1) * opts.per_page, opts.page * opts.per_page);
            // Model a stable body validator when only pagination metadata changes.
            const etag = JSON.stringify(data);
            if (opts.headers?.['if-none-match'] === etag) {
                counts.unchanged++;
                throw Object.assign(new Error('Not modified'), { status: 304 });
            }
            counts.downloaded++;
            counts.rows += data.length;
            return { data, headers: { etag, link: all.length > opts.page * opts.per_page ? '<https://api.github.example/next>; rel="next"' : undefined } };
        }) as unknown as NonNullable<Parameters<typeof fetchConditionalCommentPages>[0]['request']>,
    };
    return {
        client, counts,
        set: (route: Route, opts: Options, value: Row[]) => responses.set(key(route, opts), value),
        fail: (route: Route, opts: Options, page: number, status: number) => fail.set(`${key(route, opts)}:${page}`, status),
    };
}

test('100 open PRs: unchanged second pass validates both channels without downloading any history', async () => {
    const { client, counts, set } = fake();
    const prNumbers = Array.from({ length: 100 }, (_, idx) => idx + 1);
    const poll = async () => {
        for (const number of prNumbers) {
            const review = { ...options(), issue_number: undefined, pull_number: number };
            assert.deepEqual(await read(client, issue, options(number)), rows(number));
            assert.deepEqual(await read(client, inline, review), rows(number + 100));
        }
    };
    for (const number of prNumbers) {
        set(issue, options(number), rows(number));
        set(inline, { ...options(), issue_number: undefined, pull_number: number }, rows(number + 100));
    }
    await poll();
    assert.deepEqual(counts, { requests: 200, downloaded: 200, unchanged: 0, rows: 200 });
    await poll();
    assert.deepEqual(counts, { requests: 400, downloaded: 200, unchanged: 200, rows: 200 });
});

test('appended page, later-page edits and deletion are seen despite unchanged first-page ETag', async () => {
    const { client, set, counts } = fake();
    set(issue, options(), rows(1, 2));
    assert.deepEqual(await read(client), rows(1, 2));
    set(issue, options(), rows(1, 2, 3));
    assert.deepEqual(await read(client), rows(1, 2, 3));
    set(issue, options(), [...rows(1, 2), { id: 3, body: 'edited' }]);
    assert.deepEqual(await read(client), [...rows(1, 2), { id: 3, body: 'edited' }]);
    set(issue, options(), rows(1, 2));
    assert.deepEqual(await read(client), rows(1, 2));
    assert.equal(counts.unchanged, 3);
});

test('isolates repository, PR, channel and authenticated client; restart takes the normal cold path', async () => {
    const first = fake();
    first.set(issue, options(), rows(1));
    first.set(inline, options(), rows(2));
    first.set(issue, options(2), rows(3));
    first.set(issue, { ...options(), repo: 'Other' }, rows(4));
    assert.deepEqual(await read(first.client), rows(1));
    assert.deepEqual(await read(first.client, inline), rows(2));
    assert.deepEqual(await read(first.client, issue, options(2)), rows(3));
    assert.deepEqual(await read(first.client, issue, { ...options(), repo: 'Other' }), rows(4));
    const replacement = fake();
    replacement.set(issue, options(), rows(5));
    assert.deepEqual(await read(replacement.client), rows(5));
    assert.equal(replacement.counts.downloaded, 1);
});

test('failed later page refuses the whole read, then retries it; 403 never serves stale data', async () => {
    const api = fake();
    api.set(issue, options(), rows(1, 2, 3));
    await read(api.client);
    api.fail(issue, options(), 2, 503);
    await assert.rejects(read(api.client), { status: 503 });
    api.fail(issue, options(), 2, 0);
    api.set(issue, options(), rows(1, 2, 4));
    assert.deepEqual(await read(api.client), rows(1, 2, 4));
    api.fail(issue, options(), 1, 403);
    await assert.rejects(read(api.client), { status: 403 });
});

test('bounds cached page count and payload', async () => {
    const { client, set, counts } = fake();
    const large = [{ id: 1, body: 'x'.repeat(8 * 1024 * 1024) }];
    set(issue, options(), large);
    assert.deepEqual(await read(client), large);
    assert.deepEqual(await read(client), large);
    assert.equal(counts.downloaded, 2);
    const first = options(2);
    set(issue, first, rows(1));
    await read(client, issue, first);
    for (let n = 3; n <= 1026; n++) await read(client, issue, options(n));
    await read(client, issue, first);
    assert.equal(counts.unchanged, 0);
    assert.equal(counts.downloaded, 1028);
});
