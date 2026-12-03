import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collapseSupersededWorkflowRuns } from '../src/services/pullRequestStatus/pullRequestStatusCheckDedup.js';
import type { PullRequestStatusGitHub } from '../src/services/pullRequestStatus/pullRequestStatusFacts.js';

process.env.PROPR_DEMO_MODE = 'true';
const { loadPullRequestStatusChecks } = await import('../src/services/pullRequestStatus/pullRequestStatusFacts.js');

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

test('keeps only the newest run when a check re-runs inside the same suite', async () => {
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
    assert.deepEqual(kept.map(r => r.id), [20]);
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
