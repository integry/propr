import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { PullRequestStatusGitHub } from '../src/services/pullRequestStatus/pullRequestStatusFacts.js';

process.env.PROPR_DEMO_MODE = 'true';
const { loadPullRequestStatusChecks } = await import('../src/services/pullRequestStatus/pullRequestStatusFacts.js');
const { collapseSupersededWorkflowRuns } = await import('../src/services/pullRequestStatus/pullRequestStatusCheckDedup.js');
const { closeConnection } = await import('../src/db/connection.js');

after(async () => {
    await closeConnection();
});

test('collapses repeated skipped runs from the same workflow while keeping another workflow with the same job name', async () => {
    const checkRuns = [
        // Workflow 10 (main CI): passed
        { id: 100, name: 'supply-chain', status: 'completed', conclusion: 'success', check_suite: { id: 1000 } },
        { id: 101, name: 'ci', status: 'completed', conclusion: 'success', check_suite: { id: 1000 } },
        // Workflow 20 (pull_request.edited base-change guard): skipped across 3 edits
        { id: 200, name: 'supply-chain', status: 'completed', conclusion: 'skipped', check_suite: { id: 2001 } },
        { id: 201, name: 'ci', status: 'completed', conclusion: 'skipped', check_suite: { id: 2001 } },
        { id: 202, name: 'supply-chain', status: 'completed', conclusion: 'skipped', check_suite: { id: 2002 } },
        { id: 203, name: 'ci', status: 'completed', conclusion: 'skipped', check_suite: { id: 2002 } },
        { id: 204, name: 'supply-chain', status: 'completed', conclusion: 'skipped', check_suite: { id: 2003 } },
        { id: 205, name: 'ci', status: 'completed', conclusion: 'skipped', check_suite: { id: 2003 } },
    ];

    const github: PullRequestStatusGitHub = {
        request: async (route: string) => {
            if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs') {
                return { data: { total_count: checkRuns.length, check_runs: checkRuns } };
            }
            if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/status') {
                return { data: { state: 'success', total_count: 0, statuses: [] } };
            }
            if (route === 'GET /repos/{owner}/{repo}/actions/runs') {
                return {
                    data: {
                        total_count: 4,
                        workflow_runs: [
                            { check_suite_id: 2003, workflow_id: 20 },
                            { check_suite_id: 2002, workflow_id: 20 },
                            { check_suite_id: 2001, workflow_id: 20 },
                            { check_suite_id: 1000, workflow_id: 10 },
                        ],
                    },
                };
            }
            throw new Error(`unexpected route ${route}`);
        },
    };

    const checks = await loadPullRequestStatusChecks(
        { github, loadNonBlockingChecks: async () => [] },
        'acme',
        'widgets',
        'abc123',
    );

    assert.deepEqual(checks, {
        complete: true,
        reported: true,
        readFailed: false,
        passed: 2,
        failed: 0,
        pending: 0,
        failedNames: [],
        skipped: 2,
    });
});

test('skips workflow-run API reads when all check names are unique', async () => {
    let workflowLookups = 0;
    const runs = [
        { id: 1, name: 'lint', check_suite: { id: 10 } },
        { id: 2, name: 'tests', check_suite: { id: 10 } },
    ];

    const kept = await collapseSupersededWorkflowRuns(runs, async () => {
        workflowLookups += 1;
        return new Map();
    });

    assert.equal(workflowLookups, 0);
    assert.deepEqual(kept, runs);
});

test('keeps every same-name run inside one suite without a workflow lookup', async () => {
    let workflowLookups = 0;
    const runs = [
        { id: 10, name: 'tests', check_suite: { id: 500 } },
        { id: 20, name: 'tests', check_suite: { id: 500 } },
    ];

    const kept = await collapseSupersededWorkflowRuns(runs, async () => {
        workflowLookups += 1;
        return new Map();
    });

    assert.equal(workflowLookups, 0);
    assert.deepEqual(kept, runs);
});

test('reports the failure of an independent job sharing its name with a newer passing job of the suite', async () => {
    const job = (id: number, conclusion: string, suite: number) =>
        ({ id, name: 'test', status: 'completed', conclusion, check_suite: { id: suite } });
    // The second case repeats the workflow: the retained suite keeps its failing job, and the older suite is dropped.
    for (const checkRuns of [
        [job(1, 'failure', 100), job(2, 'success', 100)],
        [job(1, 'success', 90), job(2, 'success', 90), job(3, 'failure', 100), job(4, 'success', 100)],
    ]) {
        const github: PullRequestStatusGitHub = {
            request: async (route: string) => {
                if (route.endsWith('/check-runs')) return { data: { total_count: checkRuns.length, check_runs: checkRuns } };
                if (route.endsWith('/status')) return { data: { state: 'success', total_count: 0, statuses: [] } };
                return { data: { total_count: 2, workflow_runs: [{ check_suite_id: 100, workflow_id: 1 }, { check_suite_id: 90, workflow_id: 1 }] } };
            },
        };
        const checks = await loadPullRequestStatusChecks({ github, loadNonBlockingChecks: async () => [] }, 'acme', 'widgets', 'abc123');
        assert.equal(checks.failed, 1);
        assert.deepEqual(checks.failedNames, ['test']);
        assert.equal(checks.passed, 1);
    }
});

test('replaces a same-name group only with a newer group that accounts for all of it', async () => {
    const keptIds = async (older: number[], newer: number[]) => {
        const runs = [
            ...older.map(id => ({ id, name: 'test', check_suite: { id: 100 } })),
            ...newer.map(id => ({ id, name: 'test', check_suite: { id: 200 } })),
        ];
        const kept = await collapseSupersededWorkflowRuns(runs, async () => new Map([[100, 1], [200, 1]]));
        return kept.map(run => run.id);
    };

    assert.deepEqual(await keptIds([1, 2], [3, 4]), [3, 4]);
    assert.deepEqual(await keptIds([1], [2, 3]), [2, 3]);
    // One of the newer suite's jobs is not listed (yet).
    assert.deepEqual(await keptIds([1, 2], [3]), [1, 2, 3]);
    // One job of the older suite was re-run after the newer suite.
    assert.deepEqual(await keptIds([1, 5], [3, 4]), [1, 5, 3, 4]);
    // A single re-run job in the older suite is the newest execution.
    assert.deepEqual(await keptIds([5], [3]), [5]);
});

test('keeps duplicate-name runs separate when workflow lookup fails', async () => {
    const runs = [
        { id: 10, name: 'test', check_suite: { id: 100 } },
        { id: 20, name: 'test', check_suite: { id: 200 } },
    ];

    const kept = await collapseSupersededWorkflowRuns(runs, async () => {
        throw new Error('rate limited');
    });

    assert.deepEqual(kept.map(r => r.id), [10, 20]);
});

test('does not collapse two distinct workflows sharing a job name when one passes and one fails', async () => {
    const runs = [
        { id: 10, name: 'ci', check_suite: { id: 100 } },
        { id: 20, name: 'ci', check_suite: { id: 200 } },
    ];

    const kept = await collapseSupersededWorkflowRuns(runs, async () => new Map([
        [100, 1],
        [200, 2],
    ]));

    assert.deepEqual(kept.map(r => r.id), [10, 20]);
});

test('ProPR\'s own review status, failing or pending, is neither a failed nor a pending check of the head', async () => {
    const checkRuns = [
        { id: 1, name: 'build', status: 'completed', conclusion: 'success', check_suite: { id: 10 } },
        { id: 2, name: 'ProPR review', status: 'completed', conclusion: 'failure', check_suite: { id: 11 }, external_id: 'propr-review:abc123' },
    ];
    const statuses = [{ context: 'ProPR review', state: 'failure' }, { context: 'legacy', state: 'success' }];
    const github: PullRequestStatusGitHub = {
        request: async (route: string) => {
            if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs') return { data: { total_count: checkRuns.length, check_runs: checkRuns } };
            if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/status') return { data: { state: 'failure', total_count: statuses.length, statuses } };
            throw new Error(`unexpected route ${route}`);
        },
    };
    const checks = await loadPullRequestStatusChecks({ github, loadNonBlockingChecks: async () => [] }, 'acme', 'widgets', 'abc123');
    assert.deepEqual(checks, { complete: true, reported: true, readFailed: false, passed: 2, failed: 0, pending: 0, failedNames: [] });

    checkRuns[1] = { ...checkRuns[1], status: 'in_progress', conclusion: null as unknown as string };
    statuses[0] = { context: 'ProPR review', state: 'pending' };
    const pending = await loadPullRequestStatusChecks({ github, loadNonBlockingChecks: async () => [] }, 'acme', 'widgets', 'abc123');
    assert.equal(pending.pending, 0);
    assert.equal(pending.failed, 0);
});
