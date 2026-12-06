/** The `ProPR review` status published on the reviewed head commit (src/jobs/proprReviewStatus.ts). */
import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';

const { publishReviewStatus, publishUltrafixLoopEndStatus, resetReviewStatusMemoryForTesting } = await import('../src/jobs/proprReviewStatus.js');
const { buildReviewStatusVerdict, publishReviewOutcomeStatus } = await import('../src/jobs/proprReviewVerdict.js');
const { closeConnection } = await import('@propr/core');

after(closeConnection);

const SHA = 'f'.repeat(40);
const URL = 'https://github.com/acme/widgets/pull/7#issuecomment-1';

function blocker(id: number): string[] {
    return [
        `### F${id}: Blocker ${id}`,
        `- **violatedRequirement:** Requirement ${id}.`,
        `- **evidence:** src/file.ts:${id} — demonstrated failure.`,
        '- **introducedByPR:** true — the PR added it.',
        '- **requiredForMerge:** true',
        `- **minimumCorrection:** Fix ${id}.`,
    ];
}

function reviewBody(score: number, blockers = 0): string {
    return [
        '## Overall Evaluation', 'Evaluation.',
        '## Actionable Findings',
        ...(blockers ? Array.from({ length: blockers }, (_, index) => blocker(index + 1)).flat() : ['No actionable findings.']),
        '## Suggestions and Follow-ups', 'No suggestions.',
        '## Score', `Score: ${score}/10`,
    ].join('\n');
}

const result = (score: number, blockers = 0, extra: { isPartial?: boolean } = {}) => ({
    analysisResult: { success: true, response: reviewBody(score, blockers) }, commentId: 1, commentUrl: URL, ...extra,
});

interface Call { route: string; params: Record<string, unknown> }

interface Run { id: number; head_sha: string; name: string; external_id: string; status: string; conclusion?: string }

/**
 * GitHub stub that keeps the check runs it is given, like GitHub does: POST
 * creates a run with a new id, PATCH updates one, and the commit listing
 * returns them. Each route answers with the given HTTP status (201 succeeds).
 * Pass `runs` to share state between stubs (separate processes).
 */
function github(statuses: { checkRun?: number; status?: number } = {}, runs: Run[] = []) {
    const calls: Call[] = [];
    const respond = (status: number | undefined) => {
        if (!status || status < 300) return;
        throw Object.assign(new Error(status === 403 ? 'Resource not accessible by integration' : `HTTP ${status}`), { status });
    };
    return {
        calls,
        runs,
        request: async (route: string, params: Record<string, unknown> = {}) => {
            calls.push({ route, params });
            if (route.includes('/check-runs')) {
                respond(statuses.checkRun);
                if (route.startsWith('GET ')) {
                    return { data: { check_runs: runs.filter(run => run.head_sha === params.ref && run.name === params.check_name) } };
                }
                if (route.startsWith('PATCH ')) {
                    const run = runs.find(candidate => candidate.id === params.check_run_id);
                    if (!run) throw Object.assign(new Error('Not Found'), { status: 404 });
                    Object.assign(run, { status: params.status, conclusion: params.conclusion });
                    return { data: { ...run, app: { id: 99 } } };
                }
                const run: Run = { id: runs.length + 1, head_sha: String(params.head_sha), name: String(params.name),
                    external_id: String(params.external_id), status: String(params.status), conclusion: params.conclusion as string | undefined };
                runs.push(run);
                return { data: { ...run, app: { id: 99 } } };
            }
            if (route.includes('/statuses/')) { respond(statuses.status); return { data: {} }; }
            throw new Error(`unexpected ${route}`);
        },
    };
}

const writes = (gh: { calls: Call[] }) => gh.calls.filter(call => !call.route.startsWith('GET '));

const logs: Array<{ level: string; message: string }> = [];
const logger = {
    info: (_object: unknown, message: string) => { logs.push({ level: 'info', message }); },
    warn: (_object: unknown, message: string) => { logs.push({ level: 'warn', message }); },
    debug: () => {},
};
const on = async () => true;

beforeEach(() => {
    resetReviewStatusMemoryForTesting();
    logs.length = 0;
});

describe('verdict', () => {
    test('a review below the goal fails with the score, goal and blocker count', () => {
        const verdict = buildReviewStatusVerdict([result(5, 2)], {}, 7)!;
        assert.equal(verdict.state, 'failure');
        assert.match(verdict.title, /Score [0-9]+\/10, goal 7, 2 blockers/);
        assert.match(verdict.summary, /\*\*Goal:\*\* 7/);
        assert.match(verdict.summary, /\*\*Merge blockers:\*\* 2/);
        assert.match(verdict.summary, new RegExp(`Review comment: ${URL}`));
        assert.equal(verdict.detailsUrl, URL);
    });

    test('a complete review at the goal without blockers succeeds', () => {
        const verdict = buildReviewStatusVerdict([result(8)], {}, 7)!;
        assert.equal(verdict.state, 'success');
        assert.equal(verdict.title, 'Score 8/10 reached the goal of 7');
    });

    test('a partial review at or above the goal fails and says it was partial', () => {
        const partial = buildReviewStatusVerdict([result(9, 0, { isPartial: true })], {}, 7)!;
        assert.equal(partial.state, 'failure');
        assert.match(partial.title, /^Partial review/);
        assert.match(partial.summary, /The review was partial/);
        const epic = buildReviewStatusVerdict([result(9)], { epic: { partial: true, mergedCount: 2, totalCount: 5 } as never }, 7)!;
        assert.equal(epic.state, 'failure');
        assert.match(epic.summary, /only 2 of 5 plan issues are merged/);
    });

    test('the weakest reviewer decides, and no scored review publishes nothing', () => {
        assert.equal(buildReviewStatusVerdict([result(9), result(6)], {}, 7)!.state, 'failure');
        assert.equal(buildReviewStatusVerdict([{ analysisResult: { success: false, response: '' } }], {}, 7), null);
    });
});

describe('publication', () => {
    const publication = { owner: 'acme', repo: 'widgets', headSha: SHA, state: 'failure' as const, title: 'Score 5/10, goal 7, 2 blockers', summary: 'summary', detailsUrl: URL };

    test('publishes a completed check run named ProPR review on the reviewed head', async () => {
        const gh = github();
        assert.equal(await publishReviewStatus(publication, { github: gh, isEnabled: on }), 'check_run');
        assert.equal(writes(gh).length, 1);
        assert.equal(writes(gh)[0].route, 'POST /repos/{owner}/{repo}/check-runs');
        assert.deepEqual({ ...writes(gh)[0].params, completed_at: undefined }, {
            owner: 'acme', repo: 'widgets', name: 'ProPR review', head_sha: SHA, external_id: `propr-review:${SHA}`,
            details_url: URL, status: 'completed', conclusion: 'failure', completed_at: undefined,
            output: { title: 'Score 5/10, goal 7, 2 blockers', summary: 'summary' },
        });
    });

    test('a refused check run falls back to a commit status with the same name', async () => {
        const gh = github({ checkRun: 403 });
        assert.equal(await publishReviewStatus(publication, { github: gh, isEnabled: on }), 'commit_status');
        assert.deepEqual(gh.calls.map(call => call.route), ['GET /repos/{owner}/{repo}/commits/{ref}/check-runs', 'POST /repos/{owner}/{repo}/statuses/{sha}']);
        assert.deepEqual(gh.calls[1].params, {
            owner: 'acme', repo: 'widgets', sha: SHA, state: 'failure', context: 'ProPR review',
            description: 'Score 5/10, goal 7, 2 blockers', target_url: URL,
        });
        // The repository's refusal is remembered: the next publication goes straight to a commit status.
        assert.equal(await publishReviewStatus({ ...publication, state: 'in_progress' }, { github: gh, isEnabled: on }), 'commit_status');
        assert.equal(gh.calls[2].route, 'POST /repos/{owner}/{repo}/statuses/{sha}');
        assert.equal(gh.calls[2].params.state, 'pending');
    });

    test('when both are refused nothing is published, it is logged once per repository, and nothing throws', async () => {
        const gh = github({ checkRun: 404, status: 403 });
        assert.equal(await publishReviewStatus(publication, { github: gh, isEnabled: on, logger }), 'refused');
        assert.equal(await publishReviewStatus(publication, { github: gh, isEnabled: on, logger }), 'refused');
        assert.equal(logs.filter(log => log.level === 'info').length, 1);
        assert.match(logs[0].message, /Checks: write/);
    });

    test('other GitHub errors are logged and never thrown', async () => {
        assert.equal(await publishReviewStatus(publication, { github: github({ checkRun: 500 }), isEnabled: on, logger }), 'failed');
        assert.equal(logs[0].level, 'warn');
    });

    test('with the setting off nothing is published', async () => {
        const gh = github();
        assert.equal(await publishReviewStatus(publication, { github: gh, isEnabled: async () => false }), 'disabled');
        const outcome = await publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(5)],
            context: { repository: 'acme/widgets', pullRequestNumber: 7, taskId: 't', headSha: SHA },
        }, { github: gh, isEnabled: async () => false, loadGoal: async () => 7 });
        assert.equal(outcome, 'disabled');
        assert.deepEqual(gh.calls, []);
    });
});

describe('reviews and Ultrafix loops', () => {
    const context = { repository: 'acme/widgets', pullRequestNumber: 7, taskId: 't', headSha: SHA };
    function redis() {
        const values = new Map<string, string>();
        return { values, set: async (key: string, value: string) => { values.set(key, value); return 'OK' as const; },
            get: async (key: string) => values.get(key) ?? null, del: async (key: string) => Number(values.delete(key)) };
    }

    test('a plain review is judged against the instance review goal', async () => {
        const gh = github();
        await publishReviewOutcomeStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(8)], context },
            { github: gh, isEnabled: on, loadGoal: async () => 9 });
        assert.equal(writes(gh)[0].params.conclusion, 'failure');
        assert.match(String((writes(gh)[0].params.output as { title: string }).title), /goal 9/);
    });

    test('a loop review shows in progress and the loop end publishes the final review on that head', async () => {
        const gh = github();
        const store = redis();
        await publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(8)],
            context: { ...context, ultrafix: { ultrafixGoal: 8, ultrafixCycle: 2 } }, redis: store as never,
        }, { github: gh, isEnabled: on, loadGoal: async () => 3 });
        assert.equal(writes(gh)[0].params.status, 'in_progress');
        assert.equal(writes(gh)[0].params.conclusion, undefined);
        assert.match(String((writes(gh)[0].params.output as { title: string }).title), /^Ultrafix loop in progress \(cycle 2\)/);

        assert.equal(await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: true, redis: store as never },
            { github: gh, isEnabled: on }), 'check_run');
        assert.equal(writes(gh)[1].route, 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', 'the loop end completes the in-progress run');
        assert.equal(writes(gh)[1].params.check_run_id, 1);
        assert.equal(writes(gh)[1].params.conclusion, 'success', 'the loop goal (8) applies, not the instance goal');
        assert.deepEqual(gh.runs.map(run => [run.head_sha, run.status, run.conclusion]), [[SHA, 'completed', 'success']]);
        assert.equal(store.values.size, 0);
        assert.equal(await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: true, redis: store as never },
            { github: gh, isEnabled: on }), 'skipped');
    });

    test('a loop that ends without its goal never shows success', async () => {
        const gh = github();
        const store = redis();
        await publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(9)],
            context: { ...context, ultrafix: { ultrafixGoal: 7, ultrafixCycle: 1 } }, redis: store as never,
        }, { github: gh, isEnabled: on });
        await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: false, redis: store as never }, { github: gh, isEnabled: on });
        assert.equal(writes(gh)[1].params.conclusion, 'failure');
        assert.deepEqual(gh.runs.map(run => [run.status, run.conclusion]), [['completed', 'failure']]);
    });

    test('a loop end in another process completes the run opened by the loop review', async () => {
        const runs: Run[] = [];
        const store = redis();
        await publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(5, 1)],
            context: { ...context, ultrafix: { ultrafixGoal: 8, ultrafixCycle: 1 } }, redis: store as never,
        }, { github: github({}, runs), isEnabled: on });
        resetReviewStatusMemoryForTesting();
        // A fresh process: nothing in memory, only Redis and GitHub persist.
        const later = github({}, runs);
        assert.equal(await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: false, redis: store as never },
            { github: later, isEnabled: on }), 'check_run');
        assert.deepEqual(runs.map(run => [run.status, run.conclusion]), [['completed', 'failure']]);
        assert.equal(writes(later)[0].params.check_run_id, 1, 'the stored run id is updated');
    });

    test('without a stored run id the in-progress run is found by its external id and completed', async () => {
        const runs: Run[] = [];
        const store = redis();
        await publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(9)],
            context: { ...context, ultrafix: { ultrafixGoal: 7, ultrafixCycle: 1 } }, redis: store as never,
        }, { github: github({}, runs), isEnabled: on });
        const key = [...store.values.keys()][0];
        // A verdict stored without the id (an earlier version, or the run id write was lost).
        const { checkRunId, ...stored } = JSON.parse(store.values.get(key)!);
        assert.equal(checkRunId, 1);
        store.values.set(key, JSON.stringify(stored));
        const later = github({}, runs);
        await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: true, redis: store as never }, { github: later, isEnabled: on });
        assert.deepEqual(runs.map(run => [run.status, run.conclusion]), [['completed', 'success']]);
        assert.equal(writes(later)[0].route, 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}');
    });

    test('a stored run that no longer exists is replaced by a completed run', async () => {
        const runs: Run[] = [];
        const store = redis();
        store.values.set('propr:review-status:loop:acme/widgets#7', JSON.stringify({ state: 'failure', title: 't', summary: 's', headSha: SHA, checkRunId: 42 }));
        await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: false, redis: store as never }, { github: github({}, runs), isEnabled: on });
        assert.deepEqual(runs.map(run => [run.status, run.conclusion]), [['completed', 'failure']]);
    });

    test('when the loop moves to a new commit the earlier commit\'s run is completed with its own review', async () => {
        const runs: Run[] = [];
        const store = redis();
        const NEXT = 'e'.repeat(40);
        const loop = (headSha: string, score: number) => publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(score, score < 8 ? 1 : 0)],
            context: { ...context, headSha, ultrafix: { ultrafixGoal: 8, ultrafixCycle: 1 } }, redis: store as never,
        }, { github: github({}, runs), isEnabled: on });
        await loop(SHA, 5);
        await loop(NEXT, 9);
        assert.deepEqual(runs.map(run => [run.head_sha, run.status, run.conclusion]), [[SHA, 'completed', 'failure'], [NEXT, 'in_progress', undefined]]);
        await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: true, redis: store as never }, { github: github({}, runs), isEnabled: on });
        assert.deepEqual(runs.map(run => [run.head_sha, run.status, run.conclusion]), [[SHA, 'completed', 'failure'], [NEXT, 'completed', 'success']]);
    });

    test('a later review of the same commit updates the open run rather than adding one', async () => {
        const runs: Run[] = [];
        const store = redis();
        const review = (score: number) => publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(score)],
            context: { ...context, ultrafix: { ultrafixGoal: 8, ultrafixCycle: 1 } }, redis: store as never,
        }, { github: github({}, runs), isEnabled: on });
        await review(5);
        await review(9);
        assert.equal(runs.length, 1);
        await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: true, redis: store as never }, { github: github({}, runs), isEnabled: on });
        assert.deepEqual(runs.map(run => [run.status, run.conclusion]), [['completed', 'success']]);
    });
});
