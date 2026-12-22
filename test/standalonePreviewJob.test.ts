import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { db, type CommentJobData } from '@propr/core';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { checkPreviewIntent, checkPreviewPolicy, checkUnwithdrawnPreview, executeStandalonePreview, headArchive, matchesPreviewRevision, readPreviewComment, selectedPreviewTypes, type StandalonePreviewDeps } from '../src/jobs/processPullRequestPreviewJob.js';
import type { CaptureRequest } from '../src/jobs/previewSandbox.js';

after(() => db.destroy());

const sha = '1'.repeat(40);
const settings = { enabled: true, types: ['image', 'video'] as CaptureRequest['types'], instructions: 'default' };
const request: CaptureRequest = { sha, types: ['image', 'video'], context: 'Show signup', instructions: 'default' };
const checked = { sha, settings, request };
const deps = (overrides: Partial<StandalonePreviewDeps> = {}): StandalonePreviewDeps => ({
    check: async () => checked, open: async () => 73, image: () => 'local',
    archive: async ref => { assert.equal(ref, sha); return Buffer.from('archive'); },
    capture: async (_, _archive, req) => { assert.deepEqual(req, request); return new Map([['image', Buffer.from('PNG')], ['video', Buffer.from('MP4')]]); },
    publish: async () => true, failure: async () => {}, ...overrides,
});

test('bare uses repository defaults; explicit type cannot bypass disabled capture or repository workflow caps', () => {
    assert.deepEqual(selectedPreviewTypes(settings), ['image', 'video']);
    assert.deepEqual(selectedPreviewTypes({ ...settings, types: ['image'] }, 'video'), ['video']);
    assert.throws(() => selectedPreviewTypes({ ...settings, requestableTypes: ['image'] }, 'video'), /not allowed/);
    assert.throws(() => selectedPreviewTypes({ ...settings, enabled: false }, 'image'), /disabled/);
});
test('publishes the pinned SHA and exact requested assets to the existing request comment, then removes staging', async () => {
    let dir = '';
    const result = await executeStandalonePreview(deps({ publish: async (id, path, files, capture) => {
        dir = path; assert.equal(id, 73); assert.equal(capture.sha, sha);
        assert.deepEqual(files, ['.propr/previews/preview.png', '.propr/previews/preview.mp4']);
        assert.deepEqual(await Promise.all(files.map(f => readFile(join(path, f), 'utf8'))), ['PNG', 'MP4']);
        return true;
    } }));
    assert.equal(result.status, 'completed'); assert.equal(result.previewHeadSha, sha); await assert.rejects(() => stat(dir));
});
test('an edit or revoked access before capture or publication does not publish', async () => {
    for (const before of [true, false]) {
        let count = 0, notices = 0;
        const result = await executeStandalonePreview(deps({
            check: async () => before || count++ > 0 ? undefined : checked,
            failure: async () => { notices++; }, publish: async () => assert.fail(),
        }));
        assert.equal(result.status, 'cancelled'); assert.equal(notices, 0);
    }
});
test('missing requested media does not turn a partial result into success', async () => {
    let notified = false;
    const result = await executeStandalonePreview(deps({ capture: async () => new Map([['image', Buffer.from('only image')]]),
        failure: async () => { notified = true; }, publish: async () => assert.fail() }));
    assert.ok(notified); assert.equal(result.status, 'failed');
});
test('incomplete storage/upload is failed, never a successful delivery', async () => {
    const result = await executeStandalonePreview(deps({ publish: async () => false }));
    assert.equal(result.status, 'failed'); assert.equal(result.reason, 'preview_publication_incomplete');
});
test('on errors, redact provider and capture output, and remove staging', async () => {
    let dir = '';
    const result = await executeStandalonePreview(deps({ publish: async (_, path) => { dir = path; throw new Error('test-secret'); },
        failure: async (_, msg) => { assert.ok(!msg.includes('test-secret')); } }));
    assert.equal(result.status, 'failed'); await assert.rejects(() => stat(dir));
});


test('authorized video request excluded by the base workflow gets one explanatory PR comment and never captures', async () => {
    const policy = checkPreviewPolicy(sha, { enabled: true, types: ['image'], requestableTypes: ['image'] }, { mediaType: 'video', instructions: '' });
    let opens = 0;
    const notices: string[] = [];
    const result = await executeStandalonePreview(deps({
        check: async () => policy, open: async () => { opens++; return 73; },
        archive: async () => assert.fail(), capture: async () => assert.fail(), publish: async () => assert.fail(),
        failure: async (id, message) => { assert.equal(id, 73); notices.push(message); },
    }));
    assert.equal(result.status, 'failed'); assert.equal(opens, 1);
    assert.deepEqual(notices, ['The requested preview format is not allowed by the repository workflow.']);
});


test('GitHub archive transport requests the pinned tarball and consumes a streamed fetch response', async () => {
    const { Octokit } = await import('@octokit/core');
    let url = '';
    const api = new Octokit({ request: { fetch: async (target: string) => {
        url = String(target);
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
            controller.enqueue(Uint8Array.from([31, 139])); controller.enqueue(Uint8Array.from([8])); controller.close();
        } }), { headers: { 'content-type': 'application/x-gzip' } });
    } } });
    assert.deepEqual(await headArchive(api as unknown as Parameters<typeof headArchive>[0], 'integry', 'fixture', sha), Buffer.from([31, 139, 8]));
    assert.equal(url, 'https://api.github.com/repos/integry/fixture/tarball/' + sha);
});


test('exact source revision prevents edit-then-restore from reusing a request; hidden/deleted comments cancel without retry', async () => {
    const created = '2026-03-15T12:00:00Z';
    const changed = '2026-03-15T12:01:00Z';
    const restored = '2026-03-15T12:02:00Z';
    assert.equal(matchesPreviewRevision({ created_at: created, updated_at: restored }, created, changed), false);
    assert.equal(matchesPreviewRevision({ created_at: created, updated_at: changed }, created, changed), true);
    assert.equal(matchesPreviewRevision({ created_at: created }, created, created), false);
    assert.equal(matchesPreviewRevision({ created_at: created }, created, undefined), false);
    assert.equal(await readPreviewComment(async () => { throw Object.assign(new Error(), { status: 404 }); }), undefined);
    await assert.rejects(() => readPreviewComment(async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); }), /unavailable/);
});


test('capture failure after withdrawal does not patch the PR', async () => {
    let n = 0;
    const result = await executeStandalonePreview(deps({ check: async () => n++ === 0 ? checked : undefined,
        capture: async () => { throw new Error('ineligible'); }, publish: async () => assert.fail(), failure: async () => assert.fail() }));
    assert.equal(result.status, 'cancelled');
});


test('withdrawal during upload suppresses the final comment edit and all fallback notices', async () => {
    let sourceIsCurrent = true;
    let open = 0;
    let uploads = 0;
    let commentsPatched = 0;
    let dir = '';
    const result = await executeStandalonePreview(deps({
        check: async () => sourceIsCurrent ? checked : undefined, open: async () => ++open,
        publish: async (id, path, files, { beforeCommentUpdate }) => {
            dir = path;
            const { publishPullRequestCommentVisualPreviews } = await import('../src/github/visualPreviewAttachments.js');
            await publishPullRequestCommentVisualPreviews({
                owner: 'integry', repo: 'fixture', pullRequestNumber: 8, startingCommentId: id,
                worktreePath: path, taskId: 'upload-revision-fixture', body: 'Preview', beforeCommentUpdate, reportDelivery: true,
                evidence: { assets: [{ type: 'image', title: 'Image', relativePath: files[0], absolutePath: join(path, files[0]) }], toolSuggestions: [] },
                authToken: 'test-only',
                uploadAsset: async () => { uploads++; sourceIsCurrent = false; return 'https://github.com/user-attachments/assets/fixture'; },
                storeOriginals: async () => [],
                octokit: { request: async <T>(endpoint: string) => {
                    if (endpoint.startsWith('PATCH ')) commentsPatched++;
                    return { data: { id: 8, visibility: 'private' } } as T;
                } },
            });
            return true;
        },
        failure: async () => assert.fail('A withdrawn request cannot post a fallback notice'),
    }));
    assert.equal(result.status, 'cancelled'); assert.equal(uploads, 1); assert.equal(commentsPatched, 0); assert.equal(open, 1);
    await assert.rejects(() => stat(dir));
});


const stale = { sha, prBlock: 'head_changed' } as const;
const closed = { sha, prBlock: 'closed' } as const;

test('PR state notices require the still-authorized exact request in monitored scope', async () => {
    const stamp = '2026-03-15T12:00:00Z';
    const issueUrl = 'https://api.github.com/repos/integry/fixture/issues/8';
    const body = '/preview';
    const job = {
        repoOwner: 'integry', repoName: 'fixture', pullRequestNumber: 8, previewHeadSha: sha, commandCommentId: 55,
        commandCommentType: 'issue', commandCommentCreatedAt: stamp, commandCommentUpdatedAt: stamp,
        commandMeta: { mode: 'preview', instructions: '' }, comments: [{ id: 55, author: 'writer', type: 'issue', body }],
    } as CommentJobData;
    for (const blocked of [stale, closed]) {
        for (const variant of ['authorized', 'edited', 'deleted', 'revoked', 'different-pr', 'outside-scope', 'fork']) {
            let permissionReads = 0;
            const baseRepo = { id: 9, full_name: 'integry/fixture' };
            const github = { request: async (route: string) => {
                if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: {
                    state: blocked.prBlock === 'closed' ? 'closed' : 'open', issue_url: issueUrl,
                    base: { ref: 'main', repo: baseRepo }, head: { sha: '2'.repeat(40), repo: variant === 'fork' ? { id: 10 } : baseRepo },
                } };
                assert.equal(route, 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}');
                if (variant === 'deleted') throw Object.assign(new Error(), { status: 404 });
                return { data: { created_at: stamp, updated_at: variant === 'edited' ? '2026-03-15T12:01:00Z' : stamp,
                    issue_url: variant === 'different-pr' ? issueUrl.replace('/8', '/9') : issueUrl, user: { type: 'User', login: 'writer' }, body } };
            } };
            const result = await checkPreviewIntent(github as unknown as Parameters<typeof checkPreviewIntent>[0], job, {
                loadMonitoredReposStrict: async () => [{ name: baseRepo.full_name, enabled: true, baseBranch: variant === 'outside-scope' ? 'release' : 'main' }],
                githubWritePermission: async (repository, author) => {
                    permissionReads++;
                    assert.equal(repository, baseRepo.full_name); assert.equal(author, 'writer');
                    return variant !== 'revoked';
                },
            });
            assert.deepEqual(result, variant === 'authorized' ? blocked : undefined, variant);
            assert.equal(permissionReads, ['authorized', 'revoked'].includes(variant) ? 1 : 0, variant);
        }
    }
});

test('abort before or during a live PR-state check suppresses an otherwise authorized notice', async () => {
    for (const before of [true, false]) {
        let aborted = before;
        let reads = 0;
        const result = await executeStandalonePreview(deps({
            check: () => checkUnwithdrawnPreview(async () => aborted ? 'abort' : null, async () => { reads++; aborted = true; return stale; }),
            open: async () => assert.fail(), failure: async () => assert.fail(), publish: async () => assert.fail(),
        }));
        assert.equal(result.status, 'cancelled');
        assert.equal(reads, before ? 0 : 1);
    }
});

test('already changed or closed PR receives one terminal notice and starts no capture', async () => {
    for (const blocked of [stale, closed]) {
        const statuses: (string | undefined)[] = [];
        const result = await executeStandalonePreview(deps({ check: async () => blocked,
            open: async status => { statuses.push(status); return 73; },
            archive: async () => assert.fail(), capture: async () => assert.fail(), publish: async () => assert.fail(), failure: async () => assert.fail(),
        }));
        assert.equal(result.status, 'cancelled');
        assert.equal(statuses.length, 1);
        assert.match(statuses[0]!, blocked.prBlock === 'closed' ? /closed.*No media.*Reopen/ : /head changed.*No media.*current head/);
    }
});

test('head move or closure during capture settles existing receipt even when capture fails', async () => {
    for (const captureFails of [false, true]) {
        let current: typeof checked | typeof stale | typeof closed = checked;
        const notices: string[] = [];
        const result = await executeStandalonePreview(deps({ check: async () => current,
            capture: async () => { current = captureFails ? closed : stale; if (captureFails) throw new Error('test-secret'); return new Map(); },
            publish: async () => assert.fail(), failure: async (id, message) => { assert.equal(id, 73); notices.push(message); },
        }));
        assert.equal(result.status, 'cancelled');
        assert.equal(notices.length, 1);
        assert.match(notices[0], captureFails ? /closed.*No media/ : /head changed.*No media/);
        assert.doesNotMatch(notices[0], /test-secret/);
    }
});

test('state change during real publisher flow never patches media; a later withdrawn source suppresses even the status', async () => {
    for (const withdrawn of [false, true]) {
        let reread = 0;
        let staging = '';
        let uploads = 0;
        const notices: string[] = [];
        const result = await executeStandalonePreview(deps({
            check: async () => uploads === 0 ? checked : withdrawn && reread++ > 0 ? undefined : stale,
            publish: async (id, path, files, { beforeCommentUpdate }) => {
                staging = path;
                const { publishPullRequestCommentVisualPreviews } = await import('../src/github/visualPreviewAttachments.js');
                await publishPullRequestCommentVisualPreviews({
                    owner: 'integry', repo: 'fixture', pullRequestNumber: 8, startingCommentId: id,
                    worktreePath: path, taskId: 'stale-head-fixture', body: 'Preview', beforeCommentUpdate, reportDelivery: true,
                    evidence: { assets: [{ type: 'image', title: 'Image', relativePath: files[0], absolutePath: join(path, files[0]) }], toolSuggestions: [] },
                    authToken: 'test-only',
                    uploadAsset: async () => { uploads++; return 'https://github.com/user-attachments/assets/fixture'; },
                    storeOriginals: async () => [],
                    octokit: { request: async <T>(endpoint: string) => {
                        assert.ok(endpoint.startsWith('GET '), 'must not publish media to a changed head');
                        return { data: { id: 8, visibility: 'private' } } as T;
                    } },
                });
                return true;
            },
            failure: async (id, message) => { assert.equal(id, 73); notices.push(message); },
        }));
        assert.equal(result.status, 'cancelled'); assert.equal(uploads, 1);
        assert.equal(notices.length, withdrawn ? 0 : 1);
        if (!withdrawn) assert.match(notices[0], /head changed.*No media/);
        await assert.rejects(() => stat(staging));
    }
});
