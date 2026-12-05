/**
 * Integration review prompt for epic pull requests (issue #4002): the plan and
 * progress section, the fixed epic guidance, the plan-derived objective and
 * the budget treatment of the epic section.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EpicReviewContext } from '@propr/core';
import { DEFAULT_REVIEW_GUIDANCE, EPIC_INTEGRATION_REVIEW_GUIDANCE } from '@propr/shared';

const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { allocateEpicIssueSummaryAllowances } = await import('../src/jobs/epicIssueSummary.js');
const {
    buildEpicReviewObjective, formatEpicReviewPlan, EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, EPIC_ISSUE_SUMMARY_MAX_CHARS, EPIC_ISSUE_SUMMARY_MIN_CHARS,
    EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER,
} = await import('../src/jobs/epicReviewPrompt.js');

const OUTPUT_CONTRACT_TRANSITION = 'Regardless of the guidance above, you MUST use the exact output format specified below.';
const MANDATORY_SECTIONS = ['## Overall Evaluation', '## Actionable Findings', '## Suggestions and Follow-ups', '## Score'];

function epicContext(overrides: Partial<EpicReviewContext> = {}): EpicReviewContext {
    return {
        repository: 'integry/propr', prNumber: 900, epicBranch: '100-epic-review-plan-abc', headSha: 'head-2',
        plan: { draftId: 'draft-1', name: 'Epic reviews' },
        issues: [
            { issueNumber: 100, title: 'Resolve the plan', body: 'Add the resolver.\n\nIt reads the database only.', dependsOn: [], prNumber: 200, progress: 'merged',
                review: { score: 9, goal: 8, goalReached: true, blockerCount: 0, source: 'ultrafix' } },
            { issueNumber: 101, title: 'Integration prompt', body: `Render the epic section. ${'x'.repeat(2000)}`, dependsOn: [100], prNumber: 201, progress: 'merged',
                review: { score: 7, goal: 8, goalReached: false, blockerCount: 2, source: 'review' } },
            { issueNumber: 102, title: 'Docs', body: 'Document it.', dependsOn: [100, 101], prNumber: 202, progress: 'in_progress',
                review: { score: 6, goal: null, goalReached: null, blockerCount: 1, source: 'review' } },
            { issueNumber: 103, title: 'Later work', body: 'Not started.', dependsOn: [], prNumber: null, progress: 'pending', review: null },
            { issueNumber: 104, title: 'Dropped', body: 'Skipped.', dependsOn: [], prNumber: null, progress: 'skipped', review: null },
        ],
        complete: false, previousReviewHeadSha: 'head-1', previousReviewMergedIssues: null,
        ...overrides,
    };
}

function baseOptions(overrides: Record<string, unknown> = {}) {
    return {
        pullRequestNumber: 900,
        combinedCommentBody: '/review',
        commentHistory: 'some history',
        originalTaskSpec: 'original spec',
        repoOwner: 'integry',
        repoName: 'propr',
        prDiff: 'diff --git a/x b/x',
        diffStats: { filesChanged: 3, additions: 40, deletions: 2 },
        ...overrides,
    };
}

function epicOptions(overrides: Record<string, unknown> = {}) {
    const context = epicContext();
    return baseOptions({ originalTaskSpec: buildEpicReviewObjective(context), epicPlan: formatEpicReviewPlan(context), ...overrides });
}

describe('epic plan and progress', () => {
    test('lists every plan issue with state, pull request, dependencies and last review result', () => {
        const plan = formatEpicReviewPlan(epicContext());
        assert.match(plan, /^Plan: Epic reviews\n2 of 5 plan issues merged into the epic branch\./);
        assert.ok(plan.includes('- #100 Resolve the plan — state: merged; pull request: #200; depends on: none; last review: 9/10, goal 8, 0 blockers'));
        assert.ok(plan.includes('- #101 Integration prompt — state: merged; pull request: #201; depends on: #100; last review: 7/10, goal 8, 2 blockers'));
        assert.ok(plan.includes('- #102 Docs — state: in progress; pull request: #202; depends on: #100, #101; last review: 6/10, 1 blocker'));
        assert.ok(plan.includes('- #103 Later work — state: pending; pull request: none; depends on: none; last review: not reviewed'));
        assert.ok(plan.includes('- #104 Dropped — state: skipped;'));
    });

    test('a plan without a name falls back to its draft id', () => {
        assert.match(formatEpicReviewPlan(epicContext({ plan: { draftId: 'draft-9', name: null } })), /^Plan: Plan draft-9\n/);
    });
});

describe('epic objective', () => {
    test('is the plan name plus each merged issue\'s title and body summary', () => {
        const objective = buildEpicReviewObjective(epicContext());
        assert.ok(objective.startsWith('**Epic plan:** Epic reviews\n'));
        assert.ok(objective.includes('**Issue #100:** Resolve the plan\n**Summary:** Add the resolver.\n\nIt reads the database only.\n'), 'a short body is unchanged');
        assert.ok(objective.includes(`**Issue #101:** Integration prompt\n**Summary:** Render the epic section. ${'x'.repeat(2000)}\n`), 'a body within its allowance is whole');
        for (const unmerged of ['#102', '#103', '#104']) assert.ok(!objective.includes(`**Issue ${unmerged}:**`), `${unmerged} is not merged`);
        assert.ok(!objective.includes(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER));
    });

    test('a 5-issue epic with 3,000-character bodies carries every body in full', () => {
        const bodies = Array.from({ length: 5 }, (_, index) => `Goal of issue ${index}. ${'Some requirement sentence. '.repeat(200)}`.slice(0, 3000).trim());
        assert.ok(bodies.every(body => body.length >= 2990));
        const issues = bodies.map((body, index) => ({
            issueNumber: index + 1, title: `Issue ${index + 1}`, body, dependsOn: [], prNumber: 1000 + index, progress: 'merged' as const, review: null,
        }));
        const objective = buildEpicReviewObjective(epicContext({ issues: [...issues, { ...issues[0], issueNumber: 99, progress: 'pending' as const }] }));
        for (const body of bodies) assert.ok(objective.includes(`**Summary:** ${body}\n`));
        assert.ok(!objective.includes(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER));
        assert.ok(!objective.includes('**Issue #99:**'), 'not-yet-merged issues stay out');
    });

    test('a 50-issue plan stays within the total budget and each summary has at least the floor', () => {
        const body = Array.from({ length: 40 }, (_, line) => `Requirement ${line}: the service does thing ${line} correctly.`).join(' ');
        const issues = Array.from({ length: 50 }, (_, index) => ({
            issueNumber: index + 1, title: `Issue ${index + 1}`, body, dependsOn: [], prNumber: 1000 + index,
            progress: 'merged' as const, review: null,
        }));
        const objective = buildEpicReviewObjective(epicContext({ issues }));
        const summaries = objective.split('\n---\n').map(item => item.split('**Summary:** ')[1]).filter((summary): summary is string => !!summary)
            .map(summary => summary.replace(/\n(?:---\n)?$/, ''));
        assert.equal(summaries.length, 50);
        const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
        assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
        for (const summary of summaries) {
            // At least the floor; the budget holds no more than the floor for each, so exactly the floor.
            assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
            // The summary ends at the last whole sentence that fits, then the marker: blank space, not the start of
            // the next sentence, makes up the floor.
            const match = /^([^]*?) *\n\n(\[Summary shortened[^]*)$/.exec(summary);
            assert.ok(match && match[2] === EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER, summary);
            const kept = match[1];
            assert.ok(body.startsWith(kept) && kept.endsWith('correctly.') && !summary.includes('…'), kept);
            const next = body.slice(kept.length + 1).split('. ')[0];
            assert.ok(`${kept} ${next}.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`.length > EPIC_ISSUE_SUMMARY_MIN_CHARS, 'the next sentence would not fit whole');
        }
        assert.deepEqual(allocateEpicIssueSummaryAllowances(new Array(50).fill(body.length)), new Array(50).fill(EPIC_ISSUE_SUMMARY_MIN_CHARS));
        assert.ok(EPIC_ISSUE_SUMMARY_MAX_CHARS > EPIC_ISSUE_SUMMARY_MIN_CHARS);
    });

    test('a 50-issue plan fills each summary to the floor with whole sentences past one that does not fit', () => {
        const body = `Goal. ${'long '.repeat(140)}ends. ${'Short one. '.repeat(60)}`;
        const issues = Array.from({ length: 50 }, (_, index) => ({
            issueNumber: index + 1, title: `Issue ${index + 1}`, body, dependsOn: [], prNumber: 1000 + index,
            progress: 'merged' as const, review: null,
        }));
        const summaries = buildEpicReviewObjective(epicContext({ issues })).split('\n---\n')
            .map(item => item.split('**Summary:** ')[1]).filter((summary): summary is string => !!summary)
            .map(summary => summary.replace(/\n(?:---\n)?$/, ''));
        assert.equal(summaries.length, 50);
        assert.ok(summaries.reduce((sum, summary) => sum + summary.length, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        for (const summary of summaries) {
            assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
            // The short sentences after the one that does not fit are whole, and the summary ends at one of them.
            assert.match(summary, /Short one\. *\n\n\[Summary shortened/);
            assert.ok(summary.endsWith(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER) && !summary.includes('ends.') && !summary.includes('long'), summary);
            assert.ok(summary.startsWith('Goal.\n[…]\nShort one.') && !summary.replaceAll('[…]', '').includes('…'), 'no sentence is cut, nor marked as cut');
        }
    });

    test('says so when no issue has been merged yet', () => {
        const objective = buildEpicReviewObjective(epicContext({ issues: epicContext().issues.map(issue => ({ ...issue, progress: 'pending' as const })) }));
        assert.ok(objective.includes('No plan issue has been merged into the epic branch yet.'));
    });
});

describe('buildReviewPrompt — epic integration review', () => {
    test('a non-epic review has no epic section or guidance and keeps the change size comparison', () => {
        const prompt = buildReviewPrompt(baseOptions());
        assert.ok(!prompt.includes('EPIC PLAN AND PROGRESS'));
        assert.ok(!prompt.includes(EPIC_INTEGRATION_REVIEW_GUIDANCE));
        assert.ok(prompt.includes('**Change size (context for judging scope, not a requirement):**'));
        assert.equal(prompt, buildReviewPrompt(baseOptions({ epicPlan: undefined })));
    });

    test('an epic review carries the plan and progress, the integration guidance after the task guidance, and no change size', () => {
        const prompt = buildReviewPrompt(epicOptions());
        const planStart = prompt.indexOf('**EPIC PLAN AND PROGRESS');
        assert.ok(planStart > prompt.indexOf('**ORIGINAL PR OBJECTIVE'), 'after the objective sections');
        assert.ok(planStart < prompt.indexOf('**PR Diff (Current Code Changes):**'), 'before the diff');
        for (const issue of ['#100', '#101', '#102', '#103', '#104']) assert.ok(prompt.slice(planStart).includes(`- ${issue} `));
        const guidanceStart = prompt.indexOf(EPIC_INTEGRATION_REVIEW_GUIDANCE);
        assert.ok(guidanceStart > prompt.indexOf(DEFAULT_REVIEW_GUIDANCE), 'added after the default task guidance');
        assert.ok(EPIC_INTEGRATION_REVIEW_GUIDANCE.includes('do not re-review each issue in isolation'));
        assert.ok(EPIC_INTEGRATION_REVIEW_GUIDANCE.includes('In the Overall Evaluation, name the issues involved'));
        assert.ok(!prompt.includes('**Change size'));
        for (const section of MANDATORY_SECTIONS) assert.ok(prompt.includes(section));
        assert.match(prompt, /Score: N\/10/);
    });

    test('with an operator override, the epic guidance and the output-contract transition are both present', () => {
        const prompt = buildReviewPrompt(epicOptions({ reviewPromptOverride: 'Focus on security only.' }));
        assert.ok(!prompt.includes(DEFAULT_REVIEW_GUIDANCE));
        const override = prompt.indexOf('Focus on security only.');
        const transition = prompt.indexOf(OUTPUT_CONTRACT_TRANSITION);
        const guidance = prompt.indexOf(EPIC_INTEGRATION_REVIEW_GUIDANCE);
        assert.ok(override >= 0 && transition > override && guidance > transition);
    });
});

describe('buildReviewPromptWithinBudget — epic section', () => {
    const large = 'context '.repeat(6000);

    test('counts the epic section and trims it only after the bulk context sections', () => {
        const epicPlan = `${formatEpicReviewPlan(epicContext())}\n${'- #999 filler line\n'.repeat(400)}`;
        const options = epicOptions({ epicPlan, relatedContext: large, commentHistory: large, fileContents: large, prDiff: large });
        const roomy = buildReviewPromptWithinBudget(options, 200_000);
        assert.ok(roomy.sectionTokens.epicPlan > 0, 'the epic section is counted by the budget');

        const fitted = buildReviewPromptWithinBudget(options, 16_000);
        const trimmed = fitted.trimmedSections.map(trim => trim.section);
        assert.deepEqual(trimmed.slice(0, 4), ['related unchanged context', 'comment history', 'changed file contents', 'PR diff']);
        assert.ok(!trimmed.includes('epic plan and progress'), 'bulk context goes first');
        assert.ok(fitted.prompt.includes('- #100 Resolve the plan'));
        assert.ok(fitted.prompt.includes(EPIC_INTEGRATION_REVIEW_GUIDANCE));

        const tight = buildReviewPromptWithinBudget(epicOptions({ epicPlan: `${epicPlan}${'- #998 more filler\n'.repeat(4000)}`,
            originalTaskSpec: large, relatedContext: large, prDiff: large }), 16_000);
        const order = tight.trimmedSections.map(trim => trim.section);
        assert.ok(order.indexOf('epic plan and progress') > order.indexOf('PR diff'));
        assert.ok(order.indexOf('epic plan and progress') > order.indexOf('original PR objective'));
        assert.ok(tight.prompt.includes(EPIC_INTEGRATION_REVIEW_GUIDANCE), 'the fixed guidance survives trimming');
        assert.ok(!tight.prompt.includes('**Change size'), 'a trimmed epic section is still an epic review');
    });
});
