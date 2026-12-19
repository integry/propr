/** CI-failure follow-ups from check_suite, alone and next to check_run events. */
import { beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { CheckRunEvent, CheckSuiteEvent } from '@octokit/webhooks-types';

const SHA = 'c'.repeat(40);
const BOT = 'propr-dev[bot]';
let enabled = true;
let prLabels = ['propr'];
let failPrRead = false;
let nonBlocking: string[] = [];
let head = SHA;
let runs: Array<Record<string, unknown>> = [];
let listings: Array<Record<string, unknown>> = [];
let comments: Array<{ id: number; body: string; user: { login: string } }> = [];
let edits = 0;
let postError: Error | null = null;
let postErrorAfter = Infinity;
const redisValues = new Map<string, string>();
const hookCalls: unknown[][] = [];

const tick = () => new Promise(resolve => setImmediate(resolve));
const octokit = {
    paginate: async (route: string, parameters: Record<string, unknown>): Promise<unknown[]> => {
        await tick();
        if (route.includes('/commits/{ref}/check-runs')) return runs;
        if (route.includes('/check-suites/')) { listings.push(parameters); return runs; }
        if (route.endsWith('/annotations')) return [{ annotation_level: 'failure', path: 'src/a.ts', start_line: 3, message: `log of ${parameters.check_run_id}` }];
        if (route.endsWith('/comments')) return comments.map(comment => ({ ...comment }));
        return [];
    },
    request: async (route: string, parameters: Record<string, unknown>): Promise<{ data: unknown }> => {
        await tick();
        if (route.startsWith('POST ') && route.endsWith('/comments')) {
            if (postError) throw postError;
            if (comments.length >= postErrorAfter) throw new Error('Validation failed');
            comments.push({ id: comments.length + 1, body: String(parameters.body), user: { login: BOT } });
            return { data: {} };
        }
        if (route.startsWith('PATCH ')) {
            edits += 1;
            comments.find(comment => comment.id === parameters.comment_id)!.body = String(parameters.body);
            return { data: {} };
        }
        if (route.endsWith('/pulls/{pull_number}') && failPrRead) throw new Error('GitHub unavailable');
        if (route.endsWith('/pulls/{pull_number}')) return { data: { state: 'open', draft: true, labels: prLabels.map(name => ({ name })), head: { sha: head, ref: 'f' }, base: { ref: 'main' } } };
        return { data: {} };
    },
};

await mock.module('ioredis', { namedExports: { Redis: function Redis() {
    return {
        on: () => {}, quit: async () => {}, disconnect: () => {},
        get: async (key: string) => redisValues.get(key) ?? null,
        set: async (key: string, value: string, ...args: unknown[]) => {
            if (args.includes('NX') && redisValues.has(key)) return null;
            redisValues.set(key, value);
            return 'OK';
        },
        del: async (key: string) => (redisValues.delete(key) ? 1 : 0),
    };
} } });
await mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    getAuthenticatedOctokit: async () => octokit, getGitHubInstallationToken: async () => 'token',
} });
const config = await import('../packages/core/src/daemon/configLoader.js');
await mock.module('../packages/core/src/daemon/configLoader.js', { namedExports: {
    ...config,
    getBotUsername: () => BOT,
    isAutoCiFollowupEnabledForRepository: async () => enabled,
    getNonBlockingChecksForRepository: async () => nonBlocking,
} });
const { handleCheckRunEvent, handleCheckSuiteEvent, setUltrafixCheckRunHook } = await import('../packages/core/src/webhook/checkRunHandler.js');
const { closeConnection, db } = await import('../packages/core/src/db/connection.js');
const { setPersistedConfig } = await import('./fixtures/persistedConfig.js');
const { after } = await import('node:test');
after(closeConnection);
setUltrafixCheckRunHook(async (...args) => { hookCalls.push(args); });

function run(id: number, name: string, conclusion: string | null = 'failure', status = 'completed') {
    return { id, name, status, conclusion, head_sha: SHA, details_url: `https://ci.example/${id}`, html_url: null,
        pull_requests: [{ number: 7 }], output: { title: null, summary: null, text: null, annotations_count: 1 } };
}
const repository = { full_name: 'acme/widgets' };
const suiteEvent = (conclusion = 'failure') => handleCheckSuiteEvent({
    action: 'completed', repository, check_suite: { id: 55, head_sha: SHA, conclusion, pull_requests: [{ number: 7 }] },
} as unknown as CheckSuiteEvent, 'cid');
const runEvent = (check: ReturnType<typeof run>) => handleCheckRunEvent({ action: 'completed', repository, check_run: check } as unknown as CheckRunEvent, 'cid');

/** Every run has its own section, with its link, and its marker, in comments GitHub accepts. */
function assertEachReportedOnce() {
    const bodies = comments.map(comment => comment.body);
    assert.ok(bodies.every(body => body.length <= 65_536), String(bodies.map(body => body.length)));
    const lines = bodies.join('\n').split('\n');
    for (const check of runs) {
        assert.equal(lines.filter(line => line === `- Check: \`${check.name}\``).length, 1, String(check.name));
        assert.equal(lines.filter(line => line === `- Run: [View CI failure](${check.details_url})`).length, 1, String(check.name));
    }
    assert.equal(bodies.join('').match(/ci-failure-followup key=/g)?.length, runs.length);
}

beforeEach(async () => {
    await setPersistedConfig(db, 'pr_label', 'propr');
    prLabels = ['propr']; failPrRead = false;
    enabled = true; nonBlocking = []; head = SHA; runs = []; listings = []; comments = []; edits = 0; postError = null; postErrorAfter = Infinity;
    redisValues.clear();
    hookCalls.length = 0;
});

test('a failing suite posts exactly one follow-up with every failing run and its log', async () => {
    runs = [run(1, 'build'), run(2, 'lint', 'timed_out'), run(3, 'docs', 'success'), run(4, 'deploy', 'cancelled'), run(5, 'again', null, 'in_progress')];
    await suiteEvent();
    await suiteEvent();
    assert.equal(comments.length, 1);
    assert.equal(edits, 0);
    assert.match(comments[0].body, /^CI failed: \*\*build\*\*, \*\*lint\*\*\n/);
    assert.match(comments[0].body, /log of 1/);
    assert.match(comments[0].body, /log of 2/);
    assert.doesNotMatch(comments[0].body, /docs|deploy|again/);
    assert.equal(comments[0].body.match(/propr:ci-failure-followup key=/g)?.length, 2);
    assert.deepEqual(listings[0], { owner: 'acme', repo: 'widgets', check_suite_id: 55, filter: 'latest', per_page: 100 });
    assert.deepEqual(hookCalls, []);
});

test('every failing conclusion reports the failed runs inside the suite', async () => {
    for (const conclusion of ['failure', 'timed_out', 'action_required', 'cancelled', 'startup_failure']) {
        comments = []; redisValues.clear();
        runs = [run(1, 'build'), run(2, 'other', 'cancelled')];
        await suiteEvent(conclusion);
        assert.equal(comments.length, 1, conclusion);
        assert.match(comments[0].body, /^CI failed: \*\*build\*\*\n/);
    }
});

test('a suite that was only cancelled, or a stale one, starts nothing', async () => {
    runs = [run(1, 'build', 'cancelled')];
    await suiteEvent('cancelled');
    await suiteEvent('stale');
    assert.deepEqual(comments, []);
    assert.deepEqual(hookCalls, []);
});

test('check_run events before, after and together with the suite start no second follow-up', async () => {
    const [build, lint] = [run(1, 'build'), run(2, 'lint')];
    const orders: Record<string, () => Promise<unknown>> = {
        before: async () => { await runEvent(build); await runEvent(lint); await suiteEvent(); },
        after: async () => { await suiteEvent(); await runEvent(build); await runEvent(lint); },
        together: () => Promise.all([runEvent(build), suiteEvent(), runEvent(lint)]),
    };
    for (const [name, deliver] of Object.entries(orders)) {
        comments = []; redisValues.clear();
        runs = [build, lint];
        await deliver();
        assert.equal(comments.length, 1, name);
        assert.equal(comments[0].body.match(/- Check: `build`/g)?.length, 1, name);
        assert.equal(comments[0].body.match(/- Check: `lint`/g)?.length, 1, name);
    }
});

test('a suite of a replaced head and a disabled repository report nothing', async () => {
    runs = [run(1, 'build')];
    head = 'd'.repeat(40);
    await suiteEvent();
    head = SHA; enabled = false; listings = [];
    await suiteEvent();
    assert.deepEqual(comments, []);
    assert.deepEqual(listings, [], 'nothing is listed while the feature is off');
});

test('a suite only non-blocking checks failed drives the green path, also with follow-ups off', async () => {
    nonBlocking = ['flaky*'];
    runs = [run(1, 'flaky e2e'), run(2, 'build', 'success')];
    await suiteEvent();
    enabled = false;
    await suiteEvent();
    assert.deepEqual(comments, []);
    assert.equal(hookCalls.length, 2);

    runs = [run(1, 'flaky e2e'), run(2, 'build')];
    enabled = true;
    await suiteEvent();
    assert.equal(hookCalls.length, 2);
    assert.match(comments[0].body, /^CI failed: \*\*build\*\*\n/);
});

test('a green suite still drives the green path', async () => {
    await suiteEvent('success');
    assert.deepEqual(hookCalls, [['acme', 'widgets', 7, SHA]]);
    assert.deepEqual(listings, []);
});

test('many failing runs stay within GitHub\'s comment limit', async () => {
    runs = Array.from({ length: 60 }, (_, index) => ({ ...run(index + 1, `shard ${index + 1}`),
        output: { title: 'x\n'.repeat(3000), summary: null, text: null, annotations_count: 0 } }));
    await suiteEvent();
    assert.equal(comments.length, 1);
    assert.ok(comments[0].body.length <= 65_536, String(comments[0].body.length));
    assert.match(comments[0].body, /Output omitted/);
    assertEachReportedOnce();
});

test('failures that do not fit one comment continue in further ones', async () => {
    runs = Array.from({ length: 300 }, (_, index) => run(index + 1, `shard ${index + 1} ${'n'.repeat(100)}`));
    await suiteEvent();
    assert.ok(comments.length > 1);
    assertEachReportedOnce();
    const posted = comments.length;
    await suiteEvent();
    redisValues.clear();
    await suiteEvent();
    assert.equal(comments.length, posted, 'neither the claims nor the markers let a redelivery report again');
    assert.equal(edits, 0);
});

test('failures that do not fit the head\'s existing comment continue in further ones, and later ones join the last', async () => {
    const all = Array.from({ length: 300 }, (_, index) => run(index + 1, `shard ${index + 1} ${'n'.repeat(100)}`));
    await runEvent(all[0]);
    runs = all;
    await suiteEvent();
    assert.equal(edits, 1);
    assert.ok(comments.length > 1);
    assertEachReportedOnce();
    const posted = comments.length;
    runs = [...all, run(301, 'late')];
    await runEvent(runs[300] as ReturnType<typeof run>);
    assert.equal(comments.length, posted);
    assertEachReportedOnce();
});

test('a failed later comment keeps the claims of reported checks and releases the rest', async () => {
    runs = Array.from({ length: 300 }, (_, index) => run(index + 1, `shard ${index + 1} ${'n'.repeat(100)}`));
    postErrorAfter = 1;
    await suiteEvent();
    assert.equal(comments.length, 1);
    assert.equal(redisValues.size, comments[0].body.match(/ci-failure-followup key=/g)?.length);
    postErrorAfter = Infinity;
    await suiteEvent();
    assertEachReportedOnce();
});

test('a failed post releases every claim, so a redelivery reports the failures', async () => {
    runs = [run(1, 'build'), run(2, 'lint')];
    postError = new Error('Validation failed');
    await suiteEvent();
    assert.equal(redisValues.size, 0);
    postError = null;
    await suiteEvent();
    assert.equal(comments.length, 1);
});

// ProPR's own `ProPR review` status is never CI: a failing one starts no "CI failed" follow-up.
test('a failing ProPR review check run starts no follow-up and wakes nothing', async () => {
    const own = { ...run(1, 'ProPR review'), external_id: `propr-review:${SHA}` };
    runs = [own];
    await runEvent(own);
    await runEvent({ ...run(2, 'ProPR review', 'success'), external_id: `propr-review:${SHA}` });
    assert.deepEqual(comments, []);
    assert.deepEqual(hookCalls, [], 'its success is no green CI signal either');
});

test('a failing suite whose only failure is the ProPR review status starts nothing', async () => {
    runs = [run(1, 'ProPR review'), run(2, 'build', 'success')];
    await suiteEvent();
    assert.deepEqual(comments, []);
    assert.deepEqual(hookCalls, []);

    runs = [run(1, 'ProPR review'), run(2, 'build')];
    await suiteEvent();
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /^CI failed: \*\*build\*\*\n/);
    assert.doesNotMatch(comments[0].body, /ProPR review/);
});

test('a suite created by ProPR\'s own App is skipped without listing its runs', async () => {
    const { rememberProprReviewApp, resetProprReviewAppsForTesting } = await import('../packages/core/src/webhook/proprReviewCheck.js');
    rememberProprReviewApp(4242);
    try {
        runs = [run(1, 'ProPR review')];
        await handleCheckSuiteEvent({
            action: 'completed', repository,
            check_suite: { id: 56, head_sha: SHA, conclusion: 'failure', app: { id: 4242 }, pull_requests: [{ number: 7 }] },
        } as unknown as CheckSuiteEvent, 'cid');
        assert.deepEqual(listings, []);
        assert.deepEqual(comments, []);
        assert.deepEqual(hookCalls, []);
    } finally {
        resetProprReviewAppsForTesting();
    }
});

test('webhook failures require the live configured PR label; a refusal or transient read claims nothing', async () => {
    await setPersistedConfig(db, 'pr_label', 'tracked');
    runs = [run(1, 'validate')];
    for (const labels of [[], ['AI', 'propr', 'llm-dot', 'tracked-extra']]) {
        prLabels = labels;
        await suiteEvent(); await runEvent(run(1, 'validate'));
        assert.equal(comments.length, 0); assert.equal(redisValues.size, 0);
    }
    prLabels = ['tracked']; failPrRead = true;
    await suiteEvent();
    assert.equal(comments.length, 0); assert.equal(redisValues.size, 0);
    failPrRead = false;
    await runEvent(run(1, 'validate'));
    assert.equal(comments.length, 1);
    prLabels = []; runs = [run(2, 'second failure')];
    await suiteEvent();
    assert.equal(edits, 0, 'removing the label also prevents appending a new failure to the old report');
});

test('a failed ownership-config read never falls back to the default PR label', async () => {
    runs = [run(1, 'lint')];
    await db('system_configs').where({ key: 'pr_label' }).update({ value: '{broken' });
    await suiteEvent();
    assert.equal(comments.length, 0); assert.equal(redisValues.size, 0);
    await setPersistedConfig(db, 'pr_label', 'propr');
    await suiteEvent();
    assert.equal(comments.length, 1);
});

test('polling recovery shares the webhook label gate even after the runner has verified the head', async () => {
    const { recoverCiFailureFollowups } = await import('../packages/core/src/webhook/ciFailureRecovery.js');
    runs = [run(1, 'lint')];
    prLabels = ['AI', 'ultrafix'];
    await recoverCiFailureFollowups('acme', 'widgets', 7, SHA);
    assert.equal(comments.length, 0); assert.equal(redisValues.size, 0);
    prLabels = ['propr'];
    await recoverCiFailureFollowups('acme', 'widgets', 7, SHA);
    assert.equal(comments.length, 1);
});
