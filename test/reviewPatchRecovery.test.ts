import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Octokit } from '@octokit/core';
import { recoverReviewPatches } from '../src/jobs/reviewPatchRecovery.js';
import { preparePRDiff, type PRFile } from '../src/jobs/prDiffFormatting.js';
import { selectDiffFiles } from '../src/jobs/reviewDiffSelection.js';

await mock.module('@propr/core', {
    namedExports: {
        calculateCostWithCachePricing: mock.fn(), getAuthenticatedOctokit: mock.fn(),
        getDetailedUsageStats: mock.fn(), getModelPricing: mock.fn(), getOpenRouterId: mock.fn(),
        getNonBlockingChecksForRepository: async () => [], isNonBlockingCheck: () => false,
        resolveAgentTerminationReason: mock.fn(), db: {}, findPreviousReview: async () => null,
    },
});
await mock.module('../src/jobs/prCommentJobHelpers.js', {
    namedExports: { buildCommentHistory: () => '', fetchLinkedIssueContext: async () => ({}) },
});
const { fetchPRFiles, fetchPRFileContents, formatFileContents } = await import('../src/jobs/prFileUtils.js');
await mock.module('../src/jobs/prCommentJobUtils.js', {
    namedExports: { fetchPRFiles, fetchPRFileContents, formatFileContents, fetchAllComments: async () => [] },
});
const { fetchReviewContext } = await import('../src/jobs/reviewContextHelpers.js');

const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const root = 'c'.repeat(40);
const subtree = 'd'.repeat(40);
const repo = { owner: 'acme', repo: 'repo', baseSha, headSha, maxChars: 4_000_000 };
const blobId = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const added = (bytes: Buffer): PRFile => ({ status: 'added', filename: 'src/file.ts', additions: 1, deletions: 0, sha: blobId(bytes) });

// Exercise Octokit's real URL, media type and raw streaming behavior without
// a network connection. A wrong route never silently returns fixture data.
function fixture(blobs: Buffer[]) {
    const responses = new Map<string, () => Response>();
    const calls: string[] = [];
    const json = (path: string, value: unknown) => responses.set(path, () => Response.json(value));
    for (const bytes of blobs) responses.set(`git/blobs/${blobId(bytes)}`, () => new Response(bytes));
    const octokit = new Octokit({
        baseUrl: 'https://fixture.invalid',
        request: { fetch: async (url: string, init: RequestInit) => {
            const path = url.replace('https://fixture.invalid/repos/acme/repo/', '');
            calls.push(path);
            if (path.startsWith('git/blobs/') && new Headers(init.headers).get('accept') !== 'application/vnd.github.raw+json') {
                return Response.json({ message: 'Unexpected blob format' }, { status: 406 });
            }
            return responses.get(path)?.() ?? Response.json({ message: 'Not Found' }, { status: 404 });
        } },
    });
    function oldPath(name: string, bytes: Buffer) {
        json(`compare/${baseSha}...${headSha}?page=1&per_page=1`, {
            status: 'diverged', merge_base_commit: { commit: { tree: { sha: root } } },
        });
        json(`git/trees/${root}`, { sha: root, truncated: false, tree: [{ path: 'test', type: 'tree', sha: subtree }] });
        json(`git/trees/${subtree}`, { sha: subtree, truncated: false, tree: [{ path: name, type: 'blob', sha: blobId(bytes) }] });
    }
    const context = { ...repo, octokit };
    return { calls, responses, json, oldPath, context };
}

test('the real review context recovers #1646 from the merge base and keeps per-reviewer budget and snapshot checks', async () => {
    const source = (size: number, version: string) => Buffer.from(Array.from({ length: size }, (_, i) =>
        `it('${version} ${i}', () => { assert.equal(result[${i}], expected[${i}]); });\n`).join(''));
    const old = source(1474, 'old');
    const changed = source(1546, 'new');
    const { json, oldPath, context, calls } = fixture([old, changed]);
    oldPath('index.test.ts', old);
    json('pulls/42/files?per_page=100&page=1', [{
        filename: 'test/index.test.ts', sha: blobId(changed), status: 'modified', additions: 1546, deletions: 1474,
    }]);
    const data = { head: { ref: 'branch', sha: headSha }, base: { sha: baseSha }, title: 'Test', user: { login: 'test' }, body: '', labels: [] };
    json('pulls/42', data);
    const octokit = Object.assign(context.octokit, { paginate: async () => [] });
    const run = () => fetchReviewContext(octokit as never, { data }, {
        repoOwner: repo.owner, repoName: repo.repo, pullRequestNumber: 42, correlationId: 'test',
        correlatedLogger: { info() {}, warn() {}, debug() {} } as never,
    });
    const result = await run();
    assert.deepEqual(result.preparedDiff.missingPatchFiles, [], calls.join(', '));
    assert.match(result.prDiff, /@@ -1,1474 \+1,1546 @@/);
    assert.ok(result.prDiff.includes("-it('old 1473'"));
    assert.ok(result.prDiff.includes("+it('new 1545'"));
    assert.equal(result.fileContents, '', 'not relying on the small-file context');
    assert.equal(result.prepareDiff(new Set(['test/index.test.ts'])).prDiff, result.prDiff);
    const small = selectDiffFiles(result.preparedDiff, 1000, { estimate: (s: string) => s.length } as never);
    assert.deepEqual(small.budgetOmittedFiles, ['test/index.test.ts']);
    assert.ok(!small.diff.includes('new 1545'));
    json('pulls/42', { ...data, base: { sha: 'f'.repeat(40) } });
    await assert.rejects(run(), /base changed/);
});

test('added, removed and renamed files preserve exact bytes and do not follow a mutable ref or filesystem path', async () => {
    const old = Buffer.from('old\r\n');
    const changed = Buffer.from('🌎');
    const { context, oldPath } = fixture([old, changed]);
    oldPath('old.ts', old);
    const files = [added(changed), { ...added(old), filename: 'removed.ts', status: 'removed', additions: 0, deletions: 1 },
        { ...added(changed), filename: 'renamed.ts', previous_filename: 'test/old.ts', status: 'renamed', deletions: 1 }];
    const result = await recoverReviewPatches(files, context);
    assert.equal(result[0].patch, '@@ -0,0 +1 @@\n+🌎\n\\ No newline at end of file');
    assert.equal(result[1].patch, '@@ -1 +0,0 @@\n-old\r');
    assert.equal(result[2].patch, '@@ -1 +1 @@\n-old\r\n+🌎\n\\ No newline at end of file');
    assert.ok(files.every(file => !file.patch), 'do not mutate Octokit responses');
});

test('an unverifiable preimage, blob, encoding, diff or API failure remains partial', async () => {
    const plain = Buffer.from('hello\n');
    const bad = Buffer.from([255]);
    const binary = Buffer.from('a\0b');
    const cut = Buffer.from('truncated later');
    const { context, oldPath, json, responses } = fixture([plain, bad, binary]);
    oldPath('old.ts', plain);
    json(`git/trees/${subtree}`, { sha: subtree, truncated: true, tree: [{ path: 'old.ts', type: 'blob', sha: blobId(plain) }] });
    responses.set(`git/blobs/${blobId(cut)}`, () => new Response('truncated'));
    const files = [
        { ...added(plain), filename: 'test/old.ts', status: 'modified' },
        added(bad), added(binary), added(cut), added(Buffer.from('unavailable')),
        { ...added(plain), additions: 2 }, { ...added(plain), status: 'renamed' },
    ].map((file, i) => i ? { ...file, filename: `${i}.ts` } : file);
    const result = await recoverReviewPatches(files, context);
    assert.deepEqual(result, files);
    assert.equal(preparePRDiff(result, 10_000).missingPatchFiles.length, files.length);
    assert.deepEqual(await recoverReviewPatches([added(plain)], { ...context, maxChars: 5 }), [added(plain)]);
});

test('skip existing patches, metadata, binaries and unpinned reads; bound requests and favor source over lockfiles', async () => {
    const bytes = Buffer.from('one\n');
    const { context, calls } = fixture([bytes]);
    const file = added(bytes);
    const skipped = [{ ...file, patch: '@@ -0,0 +1 @@\n+one' }, { ...file, additions: 0 }, { ...file, filename: 'x.png' }];
    assert.deepEqual(await recoverReviewPatches(skipped, context), skipped);
    assert.deepEqual(await recoverReviewPatches([file], { ...context, headSha: 'branch' }), [file]);
    assert.deepEqual(calls, []);
    const locks = Array.from({ length: 10 }, (_, n) => ({ ...file, filename: `${n}/yarn.lock` }));
    const result = await recoverReviewPatches([...locks, file], context);
    assert.ok(result.at(-1)?.patch);
    assert.equal(calls.length, 8);
    assert.equal(result.filter(f => !f.patch).length, 3);
});

test('reject an oversized blob while streaming, before accepting even matching line counts', async () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 65);
    const { context, responses } = fixture([]);
    let cancelled = false;
    responses.set(`git/blobs/${blobId(bytes)}`, () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes); },
        cancel() { cancelled = true; },
    })));
    assert.deepEqual(await recoverReviewPatches([added(bytes)], context), [added(bytes)]);
    assert.ok(cancelled);
});
