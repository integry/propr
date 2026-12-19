import { strict as assert } from 'node:assert';
import { describe, mock, test } from 'node:test';
import { appendCheckToCiFailureComment } from '../packages/core/src/webhook/ciFailureCommentGrouping.js';
import {
    classifyAutomaticCiReport,
    readAutomaticCiOpenPRHead,
    rereadAutomaticCiReport,
    resolveAutomaticCiHead,
    type AutomaticCiReport,
} from '../packages/core/src/webhook/automaticCiFollowupEvidence.js';

const scope = { owner: 'Example', repo: 'Project', prNumber: 23 };
const bots = new Set(['propr-test[bot]']);
const noExplicit = { hasExplicitCommand: false, hasExplicitModel: false };
const intent = { ...noExplicit, eventType: 'issue_comment' };
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const old = 'd'.repeat(40);
const runUrl = (runId: string) => 'https://github.com/Example/Project/actions/runs/' + runId;
const url = runUrl('891');
const commentBase = { id: 123, updated_at: '2026-12-18T16:07:14Z', issue_url: 'https://api.github.com/repos/example/project/issues/23' };
const receipt = '<!-- propr:ci-failure-followup key="' + 'e'.repeat(64) + '" -->';
const headMarker = '<!-- propr:ci-failure-head sha="' + head + '" -->';
const proprBody = [
    'CI failed: unit test', '', 'Please investigate and fix this CI failure.', '', 'A suite failed.', '', receipt, headMarker,
].join('\n');
const buildBody = [
    '<!-- propr-build-check-results -->', '### Checks Failed', 'Validation failed during setup, tests, CLI packaging, linting, or build checks.',
    '', '<details>', '<summary>View Logs</summary>', '', '~~~text', 'A test failed.', '~~~', '</details>', '', '**[View Workflow](' + url + ')**',
].join('\n');
const suiteBody = [
    '<!-- propr-full-test-results -->', '### Full Test Suite Results', '', 'Validation failed during: unit tests.', '',
    '- Shard coverage verification: failure', '', '**[View Workflow](' + url + ')**', '[View uploaded artifacts](' + url + '#artifacts)',
].join('\n');
const app = { ...commentBase, body: proprBody, user: { id: 10, login: 'propr-test[bot]', type: 'Bot' } };
const actions = { ...commentBase, body: buildBody, user: { id: 41898282, login: 'github-actions[bot]', type: 'Bot' } };

const HEAD_REPO = { id: 60, full_name: 'example/project' };
const pull = {
    id: 500, number: 23, state: 'open', merge_commit_sha: merge,
    head: { sha: head, ref: 'review', repo: HEAD_REPO },
    base: { sha: base, ref: 'main', repo: HEAD_REPO },
};
const run = {
    id: 891, event: 'pull_request', path: '.github/workflows/pr-build-check.yml', status: 'completed', conclusion: 'failure',
    repository: HEAD_REPO, head_repository: HEAD_REPO, head_branch: pull.head.ref, head_sha: head, pull_requests: [pull],
};
const commit = { sha: merge, parents: [{ sha: base }, { sha: head }] };

function evidence(comment: typeof app = app) {
    return classifyAutomaticCiReport(scope, comment, intent, bots);
}

function accepted(comment: typeof app): AutomaticCiReport {
    const data = evidence(comment);
    assert.ok(data);
    return data;
}

function installation(input: { pr?: unknown; actionsRun?: unknown; mergeCommit?: unknown; comment?: unknown } = {}) {
    return { request: mock.fn(async (route: string, _parameters: Record<string, unknown>) => {
        switch (route) {
            case 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}': return { data: input.comment ?? app };
            case 'GET /repos/{owner}/{repo}/pulls/{pull_number}': return { data: input.pr ?? pull };
            case 'GET /repos/{owner}/{repo}/actions/runs/{run_id}': return { data: input.actionsRun ?? run };
            case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}': return { data: input.mergeCommit ?? commit };
            default: throw new Error('Unexpected request: ' + route);
        }
    }) };
}

describe('automatic CI report provenance', () => {
    test('binds original and producer-edited ProPR comments to one head but exact distinct revisions', () => {
        const original = accepted(app);
        assert.equal(original.updatedAt, Date.parse(commentBase.updated_at));
        assert.equal(original.origin, 'propr-app');
        if (original.origin === 'propr-app') assert.equal(original.headSha, head);
        const edited = appendCheckToCiFailureComment(proprBody, {
            title: 'second check', section: ['Another check failed.'],
            marker: receipt.replace('e'.repeat(64), 'f'.repeat(64)),
        });
        assert.ok(edited.indexOf(headMarker) < edited.lastIndexOf('key='));
        const changed = accepted({ ...app, body: edited });
        assert.equal(changed.origin, 'propr-app');
        if (changed.origin === 'propr-app') assert.equal(changed.headSha, head);
        assert.notEqual(changed.revision, original.revision);
        assert.notEqual(accepted({ ...app, updated_at: '2026-12-18T17:00:00Z' }).revision, original.revision);
        assert.equal(evidence(app)?.revision, original.revision);
    });

    test('rejects marker-only, detached, duplicate, malformed and ambiguous ProPR reports', () => {
        for (const body of [
            headMarker + '\n' + receipt, proprBody + '\n' + headMarker, proprBody + '\nextra text',
            proprBody.replace(receipt + '\n', ''), proprBody.replace(headMarker, headMarker.replace(head, head.slice(0, -1))),
            proprBody.replace('A suite failed.', receipt), proprBody.replace('\n\n' + receipt, '\n' + receipt),
            proprBody.replace(headMarker, headMarker.replace(head, old)) + '\n' + headMarker,
        ]) assert.equal(evidence({ ...app, body }), undefined, body);
    });

    test('rejects other actors, forged marker, explicit commands/models and review comments', () => {
        for (const user of [
            { ...app.user, type: 'User' }, { ...app.user, id: NaN }, { ...app.user, login: 'other[bot]' },
            { ...actions.user, id: 10 },
        ]) assert.equal(evidence({ ...app, user }), undefined);
        for (const rejected of [
            { ...intent, hasExplicitCommand: true }, { ...intent, hasExplicitModel: true }, { ...intent, eventType: 'pull_request_review_comment' },
        ]) assert.equal(classifyAutomaticCiReport(scope, app, rejected, bots), undefined);
        assert.equal(evidence({ ...actions, user: { ...actions.user, id: 12 } }), undefined);
        assert.equal(evidence({ ...actions, user: { ...app.user } }), undefined);
        assert.equal(evidence({ ...app, user: actions.user }), undefined);
    });

    test('binds a canonical issue URL to the exact repository and PR number', () => {
        for (const issue_url of [
            commentBase.issue_url + '\n', commentBase.issue_url + '?x=1', commentBase.issue_url.replace('23', '023'),
            commentBase.issue_url.replace('23', '24'), commentBase.issue_url.replace('project', 'other'),
            commentBase.issue_url.replace('api.github.com', 'other.example'),
        ]) assert.equal(evidence({ ...app, issue_url }), undefined, issue_url);
    });

    test('recognizes both trusted Actions formats with the exact canonical terminal workflow link', () => {
        const build = accepted(actions);
        assert.equal(build.origin, 'github-actions');
        if (build.origin === 'github-actions') assert.equal(build.workflowPath, run.path);
        const full = accepted({ ...actions, body: suiteBody.replaceAll('\n', '\r\n') });
        assert.deepEqual(full.origin === 'github-actions' && [full.workflowPath, full.runId], ['.github/workflows/pr-test-on-label.yml', 891]);
    });

    test('never pulls IDs from an embedded link, variant URL, different scope, or nonfailure report', () => {
        for (const replacement of [
            url.replace('Example', 'other'), url.replace('Project', 'other'), url + '?foo=1', url + '#artifacts', url + '/attempts/2',
            runUrl('0891'), runUrl('9007199254740993'), runUrl('%38%39%31'),
            url.replace('https://', 'http://'), url.replace('https://', 'https://user@'), url.replace('github.com', 'github.com.example'),
            url.replace('github.com', 'github.com:443'), url.replace('github.com', 'GITHUB.com'),
        ]) assert.equal(evidence({ ...actions, body: buildBody.replace(url, replacement) }), undefined, replacement);
        assert.equal(evidence({ ...actions, body: buildBody + '\nmore' }), undefined);
        assert.equal(evidence({ ...actions, body: buildBody.replace('setup, tests, CLI packaging, linting, or build checks.', 'something else.') }), undefined);
        assert.equal(evidence({ ...actions, body: buildBody.split('**[View Workflow]')[0] }), undefined);
        assert.equal(evidence({ ...actions, body: suiteBody.replace(url + '#artifacts', runUrl('892') + '#artifacts') }), undefined);
        assert.equal(evidence({ ...actions, body: buildBody.replace('### Checks Failed', '### Checks Passed') }), undefined);
    });

    test('authenticated worker reread binds exact stored ID, same PR, raw revision and current intent', async () => {
        const github = installation();
        const checked = await rereadAutomaticCiReport(scope, app.id, github, bots, (body) => {
            assert.equal(body, app.body);
            return noExplicit;
        });
        assert.deepEqual(github.request.mock.calls.map(call => call.arguments), [[
            'GET /repos/{owner}/{repo}/issues/comments/{comment_id}', { owner: 'Example', repo: 'Project', comment_id: 123 },
        ]]);
        assert.deepEqual(checked, { evidence: accepted(app), body: app.body, author: app.user.login });
        for (const comment of [{ ...app, id: 124 }, { ...app, issue_url: commentBase.issue_url.replace('23', '24') }]) {
            assert.equal(await rereadAutomaticCiReport(scope, app.id, installation({ comment }), bots, () => noExplicit), undefined);
        }
        assert.equal(await rereadAutomaticCiReport(scope, app.id, github, bots, () => ({ ...noExplicit, hasExplicitCommand: true })), undefined);
    });
});

const current = { status: 'current', headSha: head };
const unverified = { status: 'unverified' };

describe('automatic CI exact head proof (offline installation fixtures)', () => {
    test('ProPR proof checks a live open PR and never resolves report links', async () => {
        const github = installation();
        assert.deepEqual(await resolveAutomaticCiHead(accepted(app), github), current);
        assert.deepEqual(github.request.mock.calls.map(call => call.arguments), [[
            'GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner: 'Example', repo: 'Project', pull_number: 23 },
        ]]);
        assert.deepEqual(await resolveAutomaticCiHead(accepted(app), installation({ pr: { ...pull, state: 'closed' } })), unverified);
        assert.deepEqual(await resolveAutomaticCiHead(accepted(app), installation({ pr: { ...pull, head: { ...pull.head, sha: old } } })), { status: 'stale' });
        // Do not enroll fork contributions: the pinned direct-publish path cannot adopt them.
        assert.deepEqual(await resolveAutomaticCiHead(accepted(app), installation({
            pr: { ...pull, head: { ...pull.head, repo: { id: 999, full_name: 'fork/project' } } },
        })), { status: 'unverified' });
    });

    test('matches exact Actions run, known workflow, actual PR and current head using fixed API routes', async () => {
        const github = installation();
        assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), github), current);
        assert.deepEqual(github.request.mock.calls.map(call => call.arguments), [
            ['GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner: 'Example', repo: 'Project', pull_number: 23 }],
            ['GET /repos/{owner}/{repo}/actions/runs/{run_id}', { owner: 'Example', repo: 'Project', run_id: 891 }],
        ]);
        assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), installation({ actionsRun: { ...run, status: 'in_progress', conclusion: null } })), current);
        const full = accepted({ ...actions, body: suiteBody });
        assert.deepEqual(await resolveAutomaticCiHead(full, installation({ actionsRun: { ...run, path: '.github/workflows/pr-test-on-label.yml' } })), current);
    });

    test('accepts merge SHA only with the exact current synthetic merge and ordered base/head parents', async () => {
        const actionsRun = { ...run, head_sha: merge };
        const github = installation({ actionsRun });
        assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), github), current);
        assert.deepEqual(github.request.mock.calls.at(-1)?.arguments, [
            'GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { owner: 'Example', repo: 'Project', commit_sha: merge },
        ]);
        for (const mergeCommit of [
            { ...commit, sha: old }, { ...commit, parents: [{ sha: head }, { sha: base }] },
            { ...commit, parents: [{ sha: old }, { sha: head }] },
            { ...commit, parents: [{ sha: base }, { sha: old }] },
            { ...commit, parents: [{ sha: base }, { sha: head }, { sha: old }] },
        ]) assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), installation({ actionsRun, mergeCommit })), unverified);
        const stale = installation({ actionsRun, pr: { ...pull, merge_commit_sha: old } });
        assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), stale), unverified);
        assert.equal(stale.request.mock.callCount(), 2);
    });

    test('does not infer a report head after missing/stale/foreign association, run, repository or attempt status', async () => {
        for (const actionsRun of [
            { ...run, id: 892 }, { ...run, event: 'workflow_dispatch' }, { ...run, path: '.github/workflows/other.yml' },
            { ...run, head_branch: 'different' }, { ...run, head_sha: old }, { ...run, head_sha: head + '\n' },
            { ...run, repository: { id: 61 } }, { ...run, head_repository: null },
            { ...run, status: 'queued', conclusion: null }, { ...run, conclusion: 'action_required' },
            { ...run, pull_requests: [] }, { ...run, pull_requests: [pull, pull] }, { ...run, pull_requests: [{ ...pull, id: 501 }] },
            { ...run, pull_requests: [{ ...pull, number: 24 }] },
            { ...run, pull_requests: [{ ...pull, head: { ...pull.head, sha: old } }] },
            { ...run, pull_requests: [{ ...pull, head: { ...pull.head, repo: { id: 61 } } }] },
            { ...run, pull_requests: [{ ...pull, base: { ...pull.base, repo: { id: 61 } } }] },
        ]) assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), installation({ actionsRun })), unverified, JSON.stringify(actionsRun));
    });

    test('recovered or closed Actions runs retire only when the exact run still binds this PR', async () => {
        for (const conclusion of ['success', 'cancelled', 'neutral', 'skipped', 'stale']) {
            const actionsRun = { ...run, conclusion };
            assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), installation({ actionsRun })), { status: 'stale' });
            assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), installation({
                actionsRun: { ...actionsRun, id: 999 },
            })), unverified);
        }
    });

    test('reads an open, scoped PR head for comparison with prior pinned evidence', async () => {
        assert.deepEqual(await readAutomaticCiOpenPRHead(scope, installation()), { headSha: head, headRef: pull.head.ref });
        assert.deepEqual(await readAutomaticCiOpenPRHead(scope, installation({ pr: { ...pull, head: { ...pull.head, sha: old } } })), { headSha: old, headRef: pull.head.ref });
        assert.equal(await readAutomaticCiOpenPRHead(scope, installation({ pr: { ...pull, state: 'closed' } })), undefined);
        assert.equal(await readAutomaticCiOpenPRHead(scope, installation({ pr: { ...pull, base: { ...pull.base, repo: { id: 1, full_name: 'other/else' } } } })), undefined);
    });

    test('uncertain GitHub reads are not head proof', async () => {
        const denied = { request: mock.fn(async () => { throw new Error('temporarily unavailable'); }) };
        assert.equal(await rereadAutomaticCiReport(scope, app.id, denied, bots, () => noExplicit), undefined);
        assert.deepEqual(await resolveAutomaticCiHead(accepted(actions), denied), unverified);
        assert.equal(denied.request.mock.callCount(), 2);
    });
});
