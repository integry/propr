/**
 * Changes since the previous review: the comparison loader and the prompt
 * section it feeds (issue #4039).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const { loadChangesSinceLastReview } = await import('../src/jobs/reviewSinceLastReview.js');
const { changesSinceReviewPromptInputs } = await import('../src/jobs/reviewSinceLastReviewText.js');
const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { preparePRDiff } = await import('../src/jobs/prDiffFormatting.js');

const PREVIOUS = 'a1b2c3d4e5f6'.padEnd(40, '0');
const HEAD = 'f6e5d4c3b2a1'.padEnd(40, '9');
const logger = { info() {}, warn() {}, debug() {} };

const prFile = (filename: string, patch: string) => ({ filename, status: 'modified', additions: 1, deletions: 0, patch });
const PR_FILES = [
    prFile('src/fixed.ts', '@@ -1 +1,2 @@\n+const before = 1;\n+const fixed = true;'),
    prFile('src/new.ts', '@@ -0,0 +1 @@\n+export const added = 1;'),
    prFile('src/untouched.ts', '@@ -1 +1 @@\n+const untouched = 1;'),
];

const BASE = 'b'.repeat(40);
const OLD_MERGE_BASE = '1'.repeat(40);
const NEW_MERGE_BASE = '2'.repeat(40);

type CompareData = { status?: string; files?: unknown[]; merge_base_commit?: { sha: string } };

/**
 * `response` answers the comparison of the two heads; `baseMerge` the
 * comparisons with the base branch. By default no base was merged in between.
 */
function github(response: CompareData | Error, baseMerge: {
    previousMergeBase?: string; currentMergeBase?: string; mergedBase?: CompareData | Error;
} = {}) {
    const calls: Array<Record<string, unknown>> = [];
    const { previousMergeBase = OLD_MERGE_BASE, currentMergeBase = OLD_MERGE_BASE, mergedBase = { status: 'ahead', files: [] } } = baseMerge;
    const answer = (data: CompareData | Error) => {
        if (data instanceof Error) throw data;
        return { data };
    };
    return {
        calls,
        request: async (_route: string, params: Record<string, unknown>) => {
            calls.push(params);
            const basehead = String(params.basehead);
            if (basehead === `${BASE}...${PREVIOUS}`) return answer({ status: 'diverged', merge_base_commit: { sha: previousMergeBase } });
            if (basehead === `${BASE}...${HEAD}`) return answer({ status: 'diverged', merge_base_commit: { sha: currentMergeBase } });
            if (basehead === `${previousMergeBase}...${currentMergeBase}`) return answer(mergedBase);
            return answer(response);
        },
    };
}

const load = (gh: ReturnType<typeof github>, previous: string | null, overrides: Record<string, unknown> = {}) => loadChangesSinceLastReview(gh, {
    repoOwner: 'acme', repoName: 'repo', pullRequestNumber: 7, headSha: HEAD, baseSha: BASE, prFiles: PR_FILES,
    ioGuardMaxChars: 1_000_000, logger, readPreviousHeadSha: async () => previous, ...overrides,
});

describe('loadChangesSinceLastReview', () => {
    test('lists exactly the pull request files changed between the two heads, not files from a base merge', async () => {
        const gh = github({
            status: 'ahead',
            files: [
                prFile('src/fixed.ts', '@@ -2 +2 @@\n+const fixed = true;'),
                prFile('src/new.ts', '@@ -0,0 +1 @@\n+export const added = 1;'),
                // Arrived by merging the base branch: not a file of the pull request.
                prFile('src/from-main.ts', '@@ -1 +1 @@\n+const upstream = 1;'),
            ],
        });
        const changes = await load(gh, PREVIOUS);
        assert.equal(changes?.status, 'changes');
        if (changes?.status !== 'changes') return;
        assert.deepEqual(changes.preparedDiff.files.map(file => file.filename).sort(), ['src/fixed.ts', 'src/new.ts']);
        // Only the file whose whole pull request change happened since the previous review is shown in full.
        assert.deepEqual([...changes.fullyShownFiles], ['src/new.ts']);
        assert.equal(gh.calls[0].basehead, `${PREVIOUS}...${HEAD}`);
    });

    test('leaves out a pull request file the merged base branch also changed, and names it', async () => {
        // The previous head already changed src/fixed.ts; the author then merged a base branch that changed
        // another part of it, and touched only src/new.ts. The comparison mixes both into src/fixed.ts.
        const gh = github({
            status: 'ahead',
            files: [
                prFile('src/fixed.ts', '@@ -40 +40 @@\n+const upstreamEdit = 1;'),
                prFile('src/new.ts', '@@ -0,0 +1 @@\n+export const added = 1;'),
            ],
        }, {
            currentMergeBase: NEW_MERGE_BASE,
            mergedBase: { status: 'ahead', files: [prFile('src/fixed.ts', '@@ -40 +40 @@\n+const upstreamEdit = 1;'), prFile('src/elsewhere.ts', '+x')] },
        });
        const changes = await load(gh, PREVIOUS);
        assert.equal(changes?.status, 'changes');
        if (changes?.status !== 'changes') return;
        assert.deepEqual(changes.preparedDiff.files.map(file => file.filename), ['src/new.ts']);
        assert.deepEqual(changes.notIsolatedFiles, ['src/fixed.ts']);
        assert.ok(!changes.fullyShownFiles.has('src/fixed.ts'));
        assert.ok(gh.calls.some(call => call.basehead === `${OLD_MERGE_BASE}...${NEW_MERGE_BASE}`));

        const inputs = changesSinceReviewPromptInputs(changes);
        const prompt = buildReviewPrompt({
            pullRequestNumber: 7, combinedCommentBody: '/review', commentHistory: '', prDiff: 'diff', ...inputs.options,
            changesSinceReview: '## src/new.ts',
        });
        const section = prompt.slice(prompt.indexOf('**Changes since the previous review'), prompt.indexOf('**PR Diff (Current Code Changes):**'));
        assert.ok(section.includes('These are the complete changes to the pull request\'s other files since the previous review'));
        assert.ok(section.includes('could not be separated from the merged ones and are not shown here; review them in the full PR diff: `src/fixed.ts`.'));
        assert.ok(!section.includes('upstreamEdit'));
    });

    test('does not claim no file changed when every changed file mixes in a merged base branch', async () => {
        const gh = github({ status: 'ahead', files: [prFile('src/fixed.ts', '+upstreamEdit')] }, {
            currentMergeBase: NEW_MERGE_BASE, mergedBase: { status: 'ahead', files: [prFile('src/fixed.ts', '+upstreamEdit')] },
        });
        const inputs = changesSinceReviewPromptInputs(await load(gh, PREVIOUS));
        const result = buildReviewPromptWithinBudget({
            pullRequestNumber: 7, combinedCommentBody: '/review', commentHistory: '', ...inputs.options,
        }, 200_000, '', { preparedDiff: preparePRDiff(PR_FILES, 1_000_000), ...inputs.budget });
        assert.ok(!result.prompt.includes('None of the pull request\'s files changed since the previous review.'));
        assert.ok(result.prompt.includes('No other pull request file changed since the previous review.'));
    });

    test('cannot isolate the changes when the merged base branch range cannot be read', async () => {
        const files = [prFile('src/fixed.ts', '+x')];
        for (const [baseMerge, overrides] of [
            [{ currentMergeBase: NEW_MERGE_BASE, mergedBase: new Error('socket hang up') }, {}],
            [{ currentMergeBase: NEW_MERGE_BASE, mergedBase: { status: 'diverged', files: [] } }, {}],
            [{ currentMergeBase: NEW_MERGE_BASE, mergedBase: { status: 'ahead', files: Array.from({ length: 300 }, (_, index) => prFile(`u${index}.ts`, '+x')) } }, {}],
            [{}, { baseSha: null }],
        ] as const) {
            const changes = await load(github({ status: 'ahead', files }, baseMerge), PREVIOUS, overrides);
            assert.equal(changes?.status, 'unavailable');
        }
    });

    test('is absent without an earlier review, at an unchanged head, and when the read fails', async () => {
        const gh = github({ status: 'ahead', files: [] });
        assert.equal(await load(gh, null), null);
        assert.equal(await load(gh, HEAD), null);
        assert.equal(await load(gh, PREVIOUS, { readPreviousHeadSha: async () => { throw new Error('db down'); } }), null);
        assert.equal(gh.calls.length, 0, 'no comparison without a different previous head');
    });

    test('cannot isolate the changes after a force push or a failed comparison, and never throws', async () => {
        for (const response of [
            { status: 'diverged', files: [] },
            Object.assign(new Error('No common ancestor'), { status: 404 }),
            new Error('socket hang up'),
            { status: 'ahead', files: Array.from({ length: 300 }, (_, index) => prFile(`f${index}.ts`, '+x')) },
        ]) {
            const changes = await load(github(response), PREVIOUS);
            assert.equal(changes?.status, 'unavailable');
            assert.equal(changes?.previousHeadSha, PREVIOUS);
        }
    });
});

describe('changes since the previous review in the prompt', () => {
    const base = {
        pullRequestNumber: 7, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'objective',
        repoOwner: 'acme', repoName: 'repo',
    };

    async function changesFor(files: ReturnType<typeof prFile>[]) {
        const changes = await load(github({ status: 'ahead', files }), PREVIOUS);
        return changesSinceReviewPromptInputs(changes);
    }

    test('renders the section ahead of the full diff, with the previous head', async () => {
        const inputs = await changesFor([prFile('src/fixed.ts', '@@ -2 +2 @@\n+const fixed = true;')]);
        const result = buildReviewPromptWithinBudget({ ...base, ...inputs.options }, 200_000, '', {
            preparedDiff: preparePRDiff(PR_FILES, 1_000_000), ...inputs.budget,
        });
        const heading = `**Changes since the previous review (head \`${PREVIOUS.slice(0, 12)}\`):**`;
        assert.ok(result.prompt.includes(heading));
        assert.ok(result.prompt.includes('These are the complete changes to the pull request\'s files since the previous review, so review them first; the full PR diff below may be shortened'));
        assert.ok(result.prompt.indexOf(heading) < result.prompt.indexOf('**PR Diff (Current Code Changes):**'));
        const section = result.prompt.slice(result.prompt.indexOf(heading), result.prompt.indexOf('**PR Diff (Current Code Changes):**'));
        assert.ok(section.includes('## src/fixed.ts'));
        assert.ok(!section.includes('src/untouched.ts'));
    });

    test('says the changes could not be isolated after a force push', async () => {
        const inputs = changesSinceReviewPromptInputs(await load(github({ status: 'diverged' }), PREVIOUS));
        const prompt = buildReviewPrompt({ ...base, prDiff: 'diff', ...inputs.options });
        assert.ok(prompt.includes(`The changes since the previous review (head \`${PREVIOUS.slice(0, 12)}\`) could not be isolated`));
        assert.ok(!prompt.includes('**Changes since the previous review'));
    });

    test('a first review and a re-review at an unchanged head produce the prompt of before', async () => {
        const before = buildReviewPrompt({ ...base, prDiff: 'diff' });
        for (const previous of [null, HEAD]) {
            const inputs = changesSinceReviewPromptInputs(await load(github({ status: 'ahead', files: [] }), previous));
            assert.deepEqual(inputs, { options: {}, budget: {} });
            assert.equal(buildReviewPrompt({ ...base, prDiff: 'diff', ...inputs.options }), before);
        }
    });

    test('states that no pull request file changed when only the base branch was merged', async () => {
        const inputs = await changesFor([prFile('src/from-main.ts', '+upstream')]);
        const result = buildReviewPromptWithinBudget({ ...base, ...inputs.options }, 200_000, '', { preparedDiff: preparePRDiff(PR_FILES, 1_000_000), ...inputs.budget });
        assert.ok(result.prompt.includes('None of the pull request\'s files changed since the previous review.'));
        assert.ok(!result.prompt.includes('src/from-main.ts'));
    });
});
