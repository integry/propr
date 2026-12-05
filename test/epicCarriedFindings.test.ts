/**
 * Unresolved findings carried from issue reviews into the epic review prompt
 * (issue #4005): selection rules, parser reuse on a real published review
 * comment, fetch and parse failure fallback, caps and budget trimming.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { EpicReviewContext, EpicReviewIssue } from '@propr/core';
import { EPIC_INTEGRATION_REVIEW_GUIDANCE } from '@propr/shared';
import { closeConnection } from '@propr/core';

after(async () => {
    await closeConnection();
});

const {
    COMMENTS_PER_PAGE, EPIC_CARRIED_FINDINGS_MAX, EPIC_CARRIED_FINDING_TITLE_MAX_CHARS, MAX_COMMENT_PAGES,
    formatEpicCarriedFindings, latestReviewFindings, loadEpicCarriedFindings, selectEpicCarriedIssues,
} = await import('../src/jobs/epicCarriedFindings.js');
const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { formatEpicReviewPlan, buildEpicReviewObjective } = await import('../src/jobs/epicReviewPrompt.js');

const BOT = 'propr-dev[bot]';
const REVIEW_COMMENT = readFileSync(new URL('./fixtures/epicIssueReviewComment.md', import.meta.url), 'utf8');
const SECTION_HEADING = '**UNRESOLVED FINDINGS FROM ISSUE REVIEWS';

function issue(overrides: Partial<EpicReviewIssue>): EpicReviewIssue {
    return { issueNumber: 1, title: 'Issue', body: '', dependsOn: [], prNumber: 10, progress: 'merged', review: null, ...overrides };
}

const review = (score: number, goal: number | null, goalReached: boolean | null, blockerCount: number) =>
    ({ score, goal, goalReached, blockerCount, source: 'review' as const });

function epicContext(issues: EpicReviewIssue[]): EpicReviewContext {
    return {
        repository: 'integry/propr', prNumber: 900, epicBranch: '100-epic-x', headSha: 'h', plan: { draftId: 'd', name: 'Epic' },
        issues, complete: false, previousReviewHeadSha: null, previousReviewMergedIssues: null,
    };
}

const CONTEXT = epicContext([
    issue({ issueNumber: 100, prNumber: 200, review: review(6, 8, false, 2) }),
    issue({ issueNumber: 101, prNumber: 201, review: review(9, 8, true, 0) }),
    issue({ issueNumber: 102, prNumber: 202, review: review(8, 8, true, 1) }),
    issue({ issueNumber: 103, prNumber: 203, review: null }),
    issue({ issueNumber: 104, prNumber: null, review: null }),
    issue({ issueNumber: 105, prNumber: 205, progress: 'in_progress', review: review(3, 8, false, 4) }),
    issue({ issueNumber: 106, prNumber: null, progress: 'pending', review: null }),
    issue({ issueNumber: 107, prNumber: null, progress: 'skipped', review: null }),
    issue({ issueNumber: 108, prNumber: 208, review: review(9, null, null, 0) }),
]);

function comment(id: number, body: string, createdAt: string, login = BOT) {
    return { id, body, created_at: createdAt, user: { login } };
}

function octokitWith(pages: Record<number, unknown>) {
    const calls: number[] = [];
    return {
        calls,
        request: async (_route: string, params: Record<string, unknown>) => {
            const pr = params.issue_number as number;
            calls.push(pr);
            const data = pages[pr];
            if (data instanceof Error) throw data;
            return { data };
        },
    };
}

describe('selection', () => {
    test('carries merged issues below goal or with blockers, lists unreviewed merged issues, ignores the rest', () => {
        const { carried, unreviewed } = selectEpicCarriedIssues(CONTEXT);
        assert.deepEqual(carried.map(entry => [entry.issueNumber, entry.prNumber]), [[100, 200], [102, 202]]);
        assert.deepEqual(unreviewed, [103, 104]);
        for (const number of [101, 105, 106, 107, 108]) {
            assert.ok(!carried.some(entry => entry.issueNumber === number) && !unreviewed.includes(number), `#${number} contributes nothing`);
        }
    });
});

describe('reading the latest review comment', () => {
    test('parses a real published review comment with the existing parser', () => {
        const findings = latestReviewFindings([comment(1, REVIEW_COMMENT, '2026-12-01T00:00:00Z')], BOT);
        assert.deepEqual(findings, [
            { id: 'F3', title: 'Budget trimming drops the plan before the objective', location: 'src/jobs/reviewPromptBuilder.ts:331', category: 'correctness' },
            { id: 'F4', title: 'Missing test for the empty plan', location: 'test/epicReviewPrompt.test.ts', category: 'tests' },
        ]);
    });

    test('uses the newest review comment by ProPR and ignores other authors and plain comments', () => {
        const older = REVIEW_COMMENT.replace('Missing test for the empty plan', 'Older title');
        const forged = REVIEW_COMMENT.replace('Missing test for the empty plan', 'Forged title');
        const findings = latestReviewFindings([
            comment(3, REVIEW_COMMENT, '2026-12-02T00:00:00Z'),
            comment(2, older, '2026-12-01T00:00:00Z'),
            comment(4, forged, '2026-12-03T00:00:00Z', 'someone'),
            comment(5, 'Thanks!', '2026-12-04T00:00:00Z'),
        ], BOT)!;
        assert.equal(findings[1].title, 'Missing test for the empty plan');
    });

    test('a failed review posted after the scored one does not shadow it', () => {
        const failed = '❌ **Review failed.** The agent timed out.\n\n<!-- propr:ai-review model="x" error="true" -->';
        const findings = latestReviewFindings([
            comment(1, REVIEW_COMMENT, '2026-12-01T00:00:00Z'),
            comment(2, failed, '2026-12-02T00:00:00Z'),
        ], BOT);
        assert.deepEqual(findings?.map(finding => finding.id), ['F3', 'F4']);
        assert.equal(latestReviewFindings([comment(2, failed, '2026-12-02T00:00:00Z')], BOT), null, 'only a failed review: findings unavailable');
    });

    test('a review comment that cannot be parsed yields null; a clean one yields no findings', () => {
        assert.equal(latestReviewFindings([comment(1, 'garbled\n<!-- propr:ai-review model="x" -->', '2026-12-01T00:00:00Z')], BOT), null);
        assert.equal(latestReviewFindings([], BOT), null);
        const clean = '## Overall Evaluation\n\nGood.\n\n## Merge blockers\n\nNo merge blockers.\n\n## Suggestions\n\nThese are optional follow-ups and are not sent to `/fix`.\n\nNo suggestions.\n\n## Score\n\nScore: 7/10\n<!-- propr:ai-review model="x" -->';
        assert.deepEqual(latestReviewFindings([comment(1, clean, '2026-12-01T00:00:00Z')], BOT), []);
    });

    test('a below-goal review with suggestions but no blockers is read as having no findings, not as unavailable', () => {
        // The published fixture with its merge blockers removed: suggestion S2 and a 6/10 score remain.
        const blockers = REVIEW_COMMENT.slice(REVIEW_COMMENT.indexOf('## Merge blockers'), REVIEW_COMMENT.indexOf('## Suggestions'));
        const suggestionsOnly = REVIEW_COMMENT.replace(blockers, '## Merge blockers\n\nNo merge blockers.\n\n');
        assert.ok(suggestionsOnly.includes('### S2: 🟢 Cache the plan between cycles') && suggestionsOnly.includes('Score: 6/10'));
        assert.deepEqual(latestReviewFindings([comment(1, suggestionsOnly, '2026-12-01T00:00:00Z')], BOT), []);
        const text = formatEpicCarriedFindings([{ issueNumber: 100, prNumber: 200, review: review(6, 8, false, 0), findings: [] }], []);
        assert.ok(!text.includes('findings unavailable'));
    });

    test('loads each pull request once, and a failed fetch degrades to null for that issue only', async () => {
        const { carried } = selectEpicCarriedIssues(CONTEXT);
        const octokit = octokitWith({ 200: [comment(1, REVIEW_COMMENT, '2026-12-01T00:00:00Z')], 202: new Error('HTTP 502') });
        const errors: number[] = [];
        const duplicated = [...carried, carried[0]];
        const results = await loadEpicCarriedFindings(octokit, duplicated, {
            repoOwner: 'integry', repoName: 'propr', reviewerLogin: BOT, concurrency: 2, onError: pr => errors.push(pr),
        });
        assert.deepEqual(octokit.calls.sort(), [200, 202], 'each pull request is read once');
        assert.deepEqual(errors, [202]);
        assert.equal(results[0].findings?.length, 2);
        assert.equal(results[1].findings, null);
        assert.equal(results[2].findings, results[0].findings);

        const text = formatEpicCarriedFindings(results, [103]);
        assert.ok(text.includes('- Issue #100, pull request #200 (score 6/10, goal 8, 2 blockers):\n  - F3: Budget trimming drops the plan before the objective — location: src/jobs/reviewPromptBuilder.ts:331; category: correctness'));
        assert.ok(text.includes('- Issue #102, pull request #202 (score 8/10, goal 8, 1 blocker): findings unavailable'));
        assert.ok(text.includes('Merged without a recorded review: #103.'));
    });

    test('an unexpected response shape degrades like a failed fetch', async () => {
        const results = await loadEpicCarriedFindings(octokitWith({ 200: { id: 1 } }), selectEpicCarriedIssues(CONTEXT).carried.slice(0, 1), {
            repoOwner: 'integry', repoName: 'propr',
        });
        assert.equal(results[0].findings, null);
    });
});

describe('pagination', () => {
    const CLEAN_REVIEW = '## Overall Evaluation\n\nGood.\n\n## Merge blockers\n\nNo merge blockers.\n\n## Suggestions\n\nThese are optional follow-ups and are not sent to `/fix`.\n\nNo suggestions.\n\n## Score\n\nScore: 7/10\n<!-- propr:ai-review model="x" -->';

    /** A pull request with `total` comments: an older clean review first, the newest review with blockers last. */
    function pagedOctokit(total: number) {
        const pages: number[] = [];
        return {
            pages,
            request: async (_route: string, params: Record<string, unknown>) => {
                const page = params.page as number;
                const perPage = params.per_page as number;
                pages.push(page);
                const data = [];
                for (let index = (page - 1) * perPage; index < Math.min(total, page * perPage); index += 1) {
                    const at = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
                    const body = index === 0 ? CLEAN_REVIEW : index === total - 1 ? REVIEW_COMMENT : `comment ${index}`;
                    data.push(comment(index + 1, body, at));
                }
                return { data };
            },
        };
    }
    const carried = () => selectEpicCarriedIssues(CONTEXT).carried.slice(0, 1);

    test('a newer review beyond the page cap degrades to findings unavailable instead of the older clean review', async () => {
        const octokit = pagedOctokit(MAX_COMMENT_PAGES * COMMENTS_PER_PAGE + 1);
        const errors: string[] = [];
        const results = await loadEpicCarriedFindings(octokit, carried(), {
            repoOwner: 'integry', repoName: 'propr', reviewerLogin: BOT, onError: (_pr, error) => errors.push(error.message),
        });
        assert.equal(octokit.pages.length, MAX_COMMENT_PAGES, 'stops at the page cap');
        assert.equal(results[0].findings, null);
        assert.equal(errors.length, 1);
        assert.ok(formatEpicCarriedFindings(results, []).includes('findings unavailable'));
    });

    test('a history ending on a short last page within the cap is read whole', async () => {
        const octokit = pagedOctokit((MAX_COMMENT_PAGES - 1) * COMMENTS_PER_PAGE + 1);
        const results = await loadEpicCarriedFindings(octokit, carried(), { repoOwner: 'integry', repoName: 'propr', reviewerLogin: BOT });
        assert.equal(octokit.pages.length, MAX_COMMENT_PAGES);
        assert.deepEqual(results[0].findings?.map(finding => finding.id), ['F3', 'F4']);
    });
});

describe('caps', () => {
    test('lists at most the cap, truncates each finding and counts what was left out', () => {
        const many = Array.from({ length: 30 }, (_, index) => ({ id: `F${index + 1}`, title: 't'.repeat(500), location: 'a.ts:1', category: 'correctness' }));
        const carried = [100, 101].map(issueNumber => ({ issueNumber, prNumber: issueNumber + 100, review: review(5, 8, false, 30), findings: many }));
        const text = formatEpicCarriedFindings(carried, []);
        assert.equal((text.match(/^ {2}- F\d+:/gm) ?? []).length, EPIC_CARRIED_FINDINGS_MAX);
        assert.ok(text.includes('(20 more findings of this review omitted)'));
        assert.ok(text.endsWith(`20 carried findings were left out (limit ${EPIC_CARRIED_FINDINGS_MAX}).`));

        const long = formatEpicCarriedFindings([{ ...carried[0], findings: null }], []);
        assert.ok(!long.includes('t'.repeat(10)));
    });

    test('a parsed title is truncated', () => {
        const longTitle = REVIEW_COMMENT.replace('Missing test for the empty plan', 'x'.repeat(400));
        const findings = latestReviewFindings([comment(1, longTitle, '2026-12-01T00:00:00Z')], BOT)!;
        assert.equal(findings[1].title.length, EPIC_CARRIED_FINDING_TITLE_MAX_CHARS + 1);
        assert.ok(findings[1].title.endsWith('…'));
    });

    test('nothing to carry renders nothing', () => {
        assert.equal(formatEpicCarriedFindings([], []), '');
    });
});

describe('review prompt', () => {
    const carriedText = formatEpicCarriedFindings([{ issueNumber: 100, prNumber: 200, review: review(6, 8, false, 2),
        findings: latestReviewFindings([comment(1, REVIEW_COMMENT, '2026-12-01T00:00:00Z')], BOT) }], [103]);
    const options = (overrides: Record<string, unknown> = {}) => ({
        pullRequestNumber: 900, combinedCommentBody: '/review', commentHistory: 'history', repoOwner: 'integry', repoName: 'propr',
        prDiff: 'diff --git a/x b/x', originalTaskSpec: buildEpicReviewObjective(CONTEXT), epicPlan: formatEpicReviewPlan(CONTEXT),
        epicCarriedFindings: carriedText, ...overrides,
    });

    test('an epic review lists the carried findings after the plan, with the verification guidance', () => {
        const prompt = buildReviewPrompt(options());
        const start = prompt.indexOf(SECTION_HEADING);
        assert.ok(start > prompt.indexOf('**EPIC PLAN AND PROGRESS'));
        assert.ok(start < prompt.indexOf('**PR Diff (Current Code Changes):**'));
        assert.ok(prompt.includes('  - F3: Budget trimming drops the plan before the objective — location: src/jobs/reviewPromptBuilder.ts:331; category: correctness'));
        assert.ok(prompt.includes('Merged without a recorded review: #103.'));
        assert.ok(EPIC_INTEGRATION_REVIEW_GUIDANCE.includes('check each carried finding against the current epic code'));
        assert.ok(EPIC_INTEGRATION_REVIEW_GUIDANCE.includes('cites the originating issue'));
        assert.ok(EPIC_INTEGRATION_REVIEW_GUIDANCE.includes('mentioned in the Overall Evaluation as resolved and is not a blocker'));
        assert.ok(EPIC_INTEGRATION_REVIEW_GUIDANCE.includes('Carried findings are leads, not requirements'));
    });

    test('a non-epic review never renders the section; an empty section is omitted', () => {
        assert.ok(!buildReviewPrompt(options({ epicPlan: undefined })).includes(SECTION_HEADING));
        assert.ok(!buildReviewPrompt(options({ epicCarriedFindings: '' })).includes(SECTION_HEADING));
    });

    test('the budget trims the carried findings before the objective and the plan list', () => {
        const big = options({ epicCarriedFindings: `${carriedText}\n${'filler line\n'.repeat(4000)}`, prDiff: '' });
        const full = buildReviewPromptWithinBudget(big, 1_000_000);
        assert.deepEqual(full.truncatedSections, []);
        const fitted = buildReviewPromptWithinBudget(big, full.estimatedTokens - 2000);
        assert.ok(fitted.truncatedSections.includes('unresolved findings from issue reviews'));
        assert.ok(!fitted.truncatedSections.includes('epic plan and progress'));
        assert.ok(!fitted.truncatedSections.includes('original PR objective'));
        assert.ok(fitted.prompt.includes('- #100 Issue — state: merged'));
        const order = fitted.truncatedSections;
        assert.ok(order.indexOf('unresolved findings from issue reviews') > order.indexOf('comment history'));
    });
});
