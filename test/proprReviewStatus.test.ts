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

/** GitHub stub: each route answers with the given HTTP status (201 succeeds). */
function github(statuses: { checkRun?: number; status?: number } = {}) {
    const calls: Call[] = [];
    const respond = (status: number | undefined) => {
        if (!status || status < 300) return;
        throw Object.assign(new Error(status === 403 ? 'Resource not accessible by integration' : `HTTP ${status}`), { status });
    };
    return {
        calls,
        request: async (route: string, params: Record<string, unknown> = {}) => {
            calls.push({ route, params });
            if (route.includes('/check-runs')) { respond(statuses.checkRun); return { data: { id: 1, app: { id: 99 } } }; }
            if (route.includes('/statuses/')) { respond(statuses.status); return { data: {} }; }
            throw new Error(`unexpected ${route}`);
        },
    };
}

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
        assert.equal(gh.calls.length, 1);
        assert.equal(gh.calls[0].route, 'POST /repos/{owner}/{repo}/check-runs');
        assert.deepEqual({ ...gh.calls[0].params, completed_at: undefined }, {
            owner: 'acme', repo: 'widgets', name: 'ProPR review', head_sha: SHA, external_id: `propr-review:${SHA}`,
            details_url: URL, status: 'completed', conclusion: 'failure', completed_at: undefined,
            output: { title: 'Score 5/10, goal 7, 2 blockers', summary: 'summary' },
        });
    });

    test('a refused check run falls back to a commit status with the same name', async () => {
        const gh = github({ checkRun: 403 });
        assert.equal(await publishReviewStatus(publication, { github: gh, isEnabled: on }), 'commit_status');
        assert.deepEqual(gh.calls.map(call => call.route), ['POST /repos/{owner}/{repo}/check-runs', 'POST /repos/{owner}/{repo}/statuses/{sha}']);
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
        assert.equal(gh.calls[0].params.conclusion, 'failure');
        assert.match(String((gh.calls[0].params.output as { title: string }).title), /goal 9/);
    });

    test('a loop review shows in progress and the loop end publishes the final review on that head', async () => {
        const gh = github();
        const store = redis();
        await publishReviewOutcomeStatus({
            owner: 'acme', repo: 'widgets', pullRequestNumber: 7, results: [result(8)],
            context: { ...context, ultrafix: { ultrafixGoal: 8, ultrafixCycle: 2 } }, redis: store as never,
        }, { github: gh, isEnabled: on, loadGoal: async () => 3 });
        assert.equal(gh.calls[0].params.status, 'in_progress');
        assert.equal(gh.calls[0].params.conclusion, undefined);
        assert.match(String((gh.calls[0].params.output as { title: string }).title), /^Ultrafix loop in progress \(cycle 2\)/);

        assert.equal(await publishUltrafixLoopEndStatus({ owner: 'acme', repo: 'widgets', pullRequestNumber: 7, goalReached: true, redis: store as never },
            { github: gh, isEnabled: on }), 'check_run');
        assert.equal(gh.calls[1].params.head_sha, SHA);
        assert.equal(gh.calls[1].params.conclusion, 'success', 'the loop goal (8) applies, not the instance goal');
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
        assert.equal(gh.calls[1].params.conclusion, 'failure');
    });
});
