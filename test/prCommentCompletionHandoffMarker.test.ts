import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

/**
 * Review 6229573230 F27: the normal completion comment is published before
 * its durable handoff checkpoint, so it must carry the handoff's stable marker
 * (and the normal-completion flag) for restart recovery to reconcile it
 * instead of overwriting or duplicating it.
 */

const noOp = async () => undefined;
let nextCommit: { commitHash: string; filesChanged: string[] } | null = null;
const events: string[] = [];

await mock.module('@propr/core', {
    namedExports: {
        commitChanges: async () => (nextCommit ? { ...nextCommit } : null),
        cleanupPreparedVisualPreviewEvidence: noOp,
        prepareVisualPreviewEvidence: async () => ({ evidence: { assets: [], toolSuggestions: [] } }),
        loadRepositoryVisualPreviewSettings: async () => ({ enabled: false, types: [] }),
        appendVisualPreviewSection: (body: string) => body,
        renderVisualPreviewSection: () => '',
        renderVisualPreviewUploadFailureSection: () => '',
        resolveAgentTerminationReason: () => undefined,
        describeAgentTermination: () => '',
        sanitizeAgentReport: (value: string | null | undefined) => value ?? '',
        getAuthenticatedOctokit: noOp,
        db: () => ({ where: () => ({ update: async () => 1 }) }),
        TaskStates: { PROCESSING: 'processing', COMPLETED: 'completed', FAILED: 'failed', CANCELLED: 'cancelled' },
        VISUAL_PREVIEW_SLOT: '<!-- slot -->',
        AI_COMMIT_AUTHOR: { name: 'ProPR AI', email: 'ai@propr.dev' },
    },
});
for (const [name, namedExports] of Object.entries({
    prCompletionComment: { buildCompletionComment: async () => 'Follow-up done' },
    prCommentJobUtils: { buildCommitMessage: () => 'commit' },
    reviewCommentGatherer: { markReviewFindingsProcessed: noOp },
    reviewFindingSelector: { selectedReviewFeedbackIds: () => ({ findingIds: [], suggestionIds: [] }) },
    ultrafixJobHelpers: { resolveUltrafixHistoryMeta: async () => ({}) },
    prContinuation: { savePublicationCheckpoint: noOp },
    pushSalvageTimeline: { recordPushSalvageEvent: () => noOp },
    notificationRecap: { buildWorkNotificationRecap: () => '', fullNotificationSummary: () => undefined },
    prCommentAutoAssignment: { autoAssignFollowUpPullRequest: noOp },
    prCommentHandoffIntegration: {
        markExecutionHandoffCommitted: async () => { events.push('checkpoint:committed'); },
        markExecutionHandoffPushed: async () => { events.push('checkpoint:pushed'); },
        markExecutionHandoffCommentPublished: async (_state: unknown, url: string) => { events.push(`checkpoint:comment_published:${url}`); },
    },
})) {
    await mock.module(`../src/jobs/${name}.js`, { namedExports });
}
await mock.module('../src/github/visualPreviewAttachments.js', {
    namedExports: { isVisualPreviewUploadAuthenticationError: () => false, publishPullRequestCommentVisualPreviews: noOp },
});

const { handlePostExecution } = await import('../src/jobs/prCommentPostExecution.js');
const { handoffCommentMarker, HANDOFF_NORMAL_COMPLETION_MARKER } = await import('../src/jobs/followupHandoffMarker.js');

const HANDOFF = { repository: 'acme/widgets', pull_request: 7, task_id: 'task-7', incarnation: 'inc-1', generation: 3 };

interface IntegrationFixture {
    instruction: string;
    continuation?: { continuation_pr: number | null; base_branch: string; branch_name: string };
    pull(number?: number): { head: { sha: string; ref?: string }; base: { ref: string; sha: string }; mergeable?: boolean | null };
    compare(pair: string): { status: string; behind_by: number };
}
async function runFollowUp(followupHandoff: typeof HANDOFF | null, integration?: IntegrationFixture): Promise<string> {
    let body = '';
    const octokit = {
        async request(route: string, parameters: Record<string, unknown>) {
            if (integration && route.includes('/pulls/')) return { data: integration.pull(Number(parameters.pull_number)) };
            if (integration && route.includes('/compare/')) return { data: integration.compare(String(parameters.basehead)) };
            if (route.startsWith('PATCH ')) {
                body = String(parameters.body);
                events.push('publish');
                return { data: { id: parameters.comment_id, html_url: 'https://example.test/comment/900', body } };
            }
            throw new Error(`Unexpected request: ${route}`);
        },
    };
    await handlePostExecution({
        state: {
            octokit, worktreeInfo: { worktreePath: '/worktree', branchName: 'feature' }, authorsText: '@alice',
            unprocessedComments: [{ id: 11, body: integration?.instruction ?? 'please fix the widget', author: 'alice' }],
            claudeResult: { success: true, summary: 'Fixed the widget' },
            startingWorkComment: { data: { id: 900, html_url: '' } },
            followupHandoff,
        },
        job: { data: { commandMode: 'default' } },
        taskId: 'task-7',
        stateManager: { async getTaskState() { return null; }, async updateTaskState() { return undefined; } },
        context: {
            pullRequestNumber: 7, repoOwner: 'acme', repoName: 'widgets',
            publication: {
                status: '', baseRef: 'main', headSha: integration?.pull().head.sha,
                continuation: integration?.continuation,
                push: async () => ({ commitHash: nextCommit?.commitHash }),
            },
            correlatedLogger: { info() {}, warn() {}, error() {}, debug() {} },
        },
        unprocessedReviewComments: [], llm: null, redisClient: {}, prProcessingLockKey: 'lock', prProcessingLockToken: 'token',
    } as never, 'https://propr.test/tasks/task-7');
    return body;
}

beforeEach(() => {
    events.length = 0;
    nextCommit = null;
});

for (const commit of ['c'.repeat(40), null]) {
    test(`the normal completion carries the handoff marker before its checkpoint (${commit ? 'commit' : 'no changes'})`, async () => {
        nextCommit = commit ? { commitHash: commit, filesChanged: ['src/widget.ts'] } : null;
        const body = await runFollowUp({ ...HANDOFF });
        assert.ok(body.includes(handoffCommentMarker(HANDOFF)), 'recovery finds the delivered completion by the stable marker');
        assert.ok(body.includes(HANDOFF_NORMAL_COMPLETION_MARKER), 'and tells it apart from its own recovery notices');
        assert.ok(body.includes('Follow-up done'));
        // The external publication precedes the checkpoint: the window recovery reconciles.
        assert.deepEqual(events.slice(-2), ['publish', 'checkpoint:comment_published:https://example.test/comment/900']);
    });
}

test('a run without a handoff publishes no handoff marker', async () => {
    const body = await runFollowUp(null);
    assert.doesNotMatch(body, /propr-followup-handoff/);
});

test('the completion gate rejects a copied tree and accepts real merge and rebase ancestry', async t => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { execFileSync } = await import('node:child_process');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(tmpdir() + '/propr-followup-integration-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('commit', '--allow-empty', '-qm', 'common');
    git('branch', 'feature');
    await writeFile(dir + '/from-main', 'same content\n'); git('add', '.'); git('commit', '-qm', 'main advanced');
    const base = git('rev-parse', 'HEAD');
    git('switch', '-q', 'feature');
    git('checkout', 'main', '--', 'from-main'); git('commit', '-qm', 'copy main without its history');
    let head = git('rev-parse', 'HEAD');
    const copy = head;
    const fixture: IntegrationFixture = {
        instruction: 'Please merge `main` and resolve the conflicts.',
        pull: () => ({ base: { sha: base, ref: 'main' }, head: { sha: head }, mergeable: null }),
        compare: pair => {
            assert.equal(pair, `${base}...${head}`);
            const [behind, ahead] = git('rev-list', '--left-right', '--count', pair).split(/\s+/).map(Number);
            return { status: behind ? 'diverged' : ahead ? 'ahead' : 'identical', behind_by: behind };
        },
    };
    nextCommit = { commitHash: head, filesChanged: ['from-main'] };
    await assert.rejects(runFollowUp(null, fixture), /does not contain base commit.*\/merge/);
    assert.ok(!events.includes('publish'));
    nextCommit = null;
    await assert.rejects(runFollowUp(null, fixture), /does not contain base commit/); // "already fixed" claim
    git('merge', '--no-edit', 'main'); head = git('rev-parse', 'HEAD');
    nextCommit = { commitHash: head, filesChanged: [] };
    assert.match(await runFollowUp(null, fixture), /Follow-up done/);
    git('switch', '-qc', 'rebase-example', copy); git('rebase', 'main'); head = git('rev-parse', 'HEAD');
    fixture.instruction = 'Rebase this PR onto main.';
    nextCommit = { commitHash: head, filesChanged: [] };
    assert.match(await runFollowUp(null, fixture), /Follow-up done/);
});

test('retargeting, explicit conflicts or a GitHub outage never produce a success comment', async () => {
    const base = 'a'.repeat(40), head = 'c'.repeat(40);
    nextCommit = { commitHash: head, filesChanged: [] };
    for (const mode of ['conflict', 'retarget', 'outage', 'new-head']) {
        let compared = false;
        const fixture = {
            instruction: 'Resolve all merge conflicts with the base',
            pull: () => ({ base: { sha: base, ref: compared && mode === 'retarget' ? 'other' : 'main' }, head: { sha: mode === 'new-head' ? 'e'.repeat(40) : head }, mergeable: mode !== 'conflict' }),
            compare: () => { compared = true; if (mode === 'outage') throw new Error('GitHub unavailable'); return { status: 'ahead', behind_by: 0 }; },
        };
        await assert.rejects(runFollowUp(null, fixture));
        assert.ok(!events.includes('publish'));
    }
});

for (const instruction of ['resolve conflicts and merge main', 'merge the latest main into this branch', 'rebase this branch on top of main']) {
    test(`completion must verify "${instruction}" before reporting success with or without a commit`, async () => {
        const head = 'd'.repeat(40);
        for (const commit of [true, false]) {
            nextCommit = commit ? { commitHash: head, filesChanged: [] } : null;
            await assert.rejects(runFollowUp(null, {
                instruction,
                pull: () => ({ base: { sha: 'a'.repeat(40), ref: 'main' }, head: { sha: head }, mergeable: false }),
                compare: () => assert.fail('known conflict'),
            }), /GitHub still reports merge conflicts/);
            assert.ok(!events.includes('publish'));
        }
    });
}

test('fork completion proves the published continuation, not the source PR or its base', async () => {
    const reads: number[] = [];
    const head = 'd'.repeat(40), base = 'a'.repeat(40);
    nextCommit = { commitHash: head, filesChanged: [] };
    const continuation = { continuation_pr: 38, base_branch: 'release/1.2', branch_name: 'propr/continuation-pr-7' };
    const fixture: IntegrationFixture = {
        instruction: 'Please rebase this branch on top of `release/1.2`.', continuation,
        pull(number) {
            if (number) reads.push(number);
            return number === 38
                ? { base: { sha: base, ref: 'release/1.2' }, head: { sha: head, ref: 'propr/continuation-pr-7' }, mergeable: true }
                : { base: { sha: 'b'.repeat(40), ref: 'main' }, head: { sha: 'e'.repeat(40) }, mergeable: false };
        },
        compare(pair) {
            assert.equal(pair, `${base}...${head}`);
            return { status: 'ahead', behind_by: 0 };
        },
    };
    await assert.rejects(runFollowUp(null, { ...fixture, continuation: { ...continuation, continuation_pr: null } }), /not published/);
    await assert.rejects(runFollowUp(null, { ...fixture, instruction: 'Merge main' }), /source base differs/);
    assert.deepEqual(reads, []);
    await assert.rejects(runFollowUp(null, { ...fixture, continuation: { ...continuation, branch_name: 'moved' } }), /differs/);
    assert.deepEqual(reads, [38]);
    assert.ok(!events.includes('publish'));
    reads.length = 0;
    assert.match(await runFollowUp(null, fixture), /Follow-up done/);
    assert.deepEqual(reads, [38, 38]);
});

test('discussion, quoted examples and opposite-direction merges do not impose an ancestry requirement', async () => {
    const { requestsBaseIntegration } = await import('../src/jobs/followupBaseIntegration.js');
    for (const body of [
        '`merge main`', "Don't merge the latest main", 'Please do not resolve conflicts and merge main',
        '> rebase this branch on top of main', 'Merge main.css', 'Resolve conflicts and merge this PR into main',
        'Do not merge main.', '> Merge main', '```text\nMerge main\n```', 'Merge this PR into main', 'Please explain how to rebase this PR onto main', 'Merge mainstream', 'Fix conflicts in the calendar', 'Resolve conflicts with package imports', 'Update the merge conflict documentation', 'merge release/1x2',
    ]) {
        assert.equal(requestsBaseIntegration([{ body }], 'release/1.2'), false, body);
        assert.equal(requestsBaseIntegration([{ body }], 'main'), false, body);
    }
    assert.equal(requestsBaseIntegration([{ body: 'Please merge `origin/release/1.2` and resolve the conflicts.' }], 'release/1.2'), true);
});

test('editing a named object is not a request to merge or rebase a branch', async () => {
    const { requestsBaseIntegration } = await import('../src/jobs/followupBaseIntegration.js');
    for (const [base, body] of [
        ['main', 'Merge main menu and footer links into one component'],
        ['dev', 'Merge dev dependencies into one block'],
        ['release', 'Merge release notes into CHANGELOG'],
        ['main', 'Merge the base config with the overrides'],
        ['main', 'Merge main into this component'],
        ['main', 'Merge main branch settings with the defaults'],
        ['main', 'Sync with main menu changes'],
        ['main', 'Rebase it onto main layout'],
    ]) assert.equal(requestsBaseIntegration([{ body }], base), false, body);
});

test('common direct integration requests still require proof', async () => {
    const { requestsBaseIntegration } = await import('../src/jobs/followupBaseIntegration.js');
    for (const body of [
        'Hi, can you merge main and resolve the conflicts?', 'Also merge main', 'Merge in main',
        'Sync with main', 'Rebase it onto main', 'Merge main branch into this PR',
        'Merge in the latest changes from main, then run tests.', 'Please merge the base branch.',
        'Merge main then fix conflicts', 'Merge main into the pull request.',
    ]) assert.equal(requestsBaseIntegration([{ body }], 'main'), true, body);
});

test('an ordinary edit on an unpublished continuation completes without checking ancestry', async () => {
    const head = 'c'.repeat(40);
    nextCommit = { commitHash: head, filesChanged: ['menu.ts'] };
    const body = await runFollowUp(null, {
        instruction: 'Merge main menu and footer links into one component',
        continuation: { continuation_pr: null, base_branch: 'main', branch_name: 'propr/continuation-pr-7' },
        pull(number) {
            assert.equal(number, undefined, 'no verification read');
            return { head: { sha: head }, base: { ref: 'main', sha: 'a'.repeat(40) } };
        },
        compare: () => assert.fail('an unrelated edit needs no base comparison'),
    });
    assert.match(body, /Follow-up done/);
});
