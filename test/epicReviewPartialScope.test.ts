/**
 * Partial epic reviews (issue #4003): an epic PR reviewed while some plan
 * issues are pending or in progress is scoped to its merged issues, a repeat
 * review concentrates on the issues merged since the previous one, and the
 * scores of a partial review never reach the goal.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EpicReviewContext, EpicReviewIssue } from '@propr/core';

const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { ReviewTokenEstimator } = await import('../src/jobs/reviewTokenEstimator.js');
const estimate = (text: string): number => new ReviewTokenEstimator('generic-calibrated').estimate(text, { cache: false });
const { buildEpicReviewObjective, epicIssuesMergedSincePreviousReview, formatEpicReviewPlan, formatEpicReviewScope, partialEpicReviewLine } = await import('../src/jobs/epicReviewPrompt.js');

const issue = (issueNumber: number, progress: EpicReviewIssue['progress']): EpicReviewIssue => ({
    issueNumber, title: `Issue ${issueNumber}`, body: `Body ${issueNumber}`, dependsOn: [], prNumber: progress === 'pending' ? null : issueNumber + 100,
    progress, review: null,
});

function context(progress: Array<EpicReviewIssue['progress']>, overrides: Partial<EpicReviewContext> = {}): EpicReviewContext {
    const issues = progress.map((state, index) => issue(index + 1, state));
    return {
        repository: 'integry/propr', prNumber: 900, epicBranch: '1-epic-plan-abc', headSha: 'head-2',
        plan: { draftId: 'draft-1', name: 'Epic' }, issues,
        complete: issues.every(item => item.progress === 'merged' || item.progress === 'skipped'),
        previousReviewHeadSha: null, previousReviewMergedIssues: null, ...overrides,
    };
}

function promptOptions(epic: EpicReviewContext) {
    const partial = !epic.complete;
    const scope = formatEpicReviewScope(epic);
    return {
        pullRequestNumber: 900, combinedCommentBody: '/review', commentHistory: '', repoOwner: 'integry', repoName: 'propr',
        originalTaskSpec: buildEpicReviewObjective(epic), epicPlan: formatEpicReviewPlan(epic),
        epicScope: scope?.rules, epicScopeIssues: scope?.issues, epicScopeIssuesCompact: scope?.compactIssues,
        ...(partial && { epicPartialLine: partialEpicReviewLine(epic) }),
        prDiff: 'diff --git a/x b/x',
    };
}

function promptFor(epic: EpicReviewContext): string {
    return buildReviewPrompt(promptOptions(epic));
}

/** The whole scope text, rules then issue lists, as an unbudgeted prompt renders it. */
const scopeText = (scope: { rules: string; issues: string }): string => [scope.rules, scope.issues].filter(Boolean).join('\n\n');

const section = (scope: { issues: string }, heading: string): string[] => {
    const block = scope.issues.split('\n\n').find(part => part.startsWith(heading)) ?? '';
    return block.split('\n').filter(line => line.startsWith('- #')).map(line => line.split(' ')[1]);
};

describe('partial epic review scope', () => {
    test('3 of 5 merged: the prompt lists 3 merged and 2 not yet implemented issues with the scoping rule', () => {
        const epic = context(['merged', 'merged', 'in_progress', 'merged', 'pending']);
        const scope = formatEpicReviewScope(epic)!;
        assert.deepEqual(section(scope, 'Merged issues'), ['#1', '#2', '#4']);
        assert.deepEqual(section(scope, 'Not yet implemented issues'), ['#3', '#5']);
        assert.match(scope.rules, /Scoping rule: judge only the merged issues\. Work that a not-yet-implemented issue will add — a missing consumer, a stub it will fill, an interface nothing uses yet — is never a finding\./);
        assert.match(scope.rules, /only as an S# suggestion, and only when the merged code already contradicts what the plan says that issue needs/);
        const prompt = promptFor(epic);
        assert.ok(prompt.includes('**EPIC REVIEW SCOPE (which plan issues this review judges):**'));
        assert.ok(prompt.includes('the first line under the `## Overall Evaluation` heading must be exactly `Partial epic review: 3 of 5 issues merged` (keep the heading itself above it)'));
        assert.equal(partialEpicReviewLine(epic), 'Partial epic review: 3 of 5 issues merged');
    });

    test('skipped issues are neither merged nor not yet implemented', () => {
        const scope = formatEpicReviewScope(context(['merged', 'skipped', 'pending']))!;
        assert.deepEqual(section(scope, 'Merged issues'), ['#1']);
        assert.deepEqual(section(scope, 'Not yet implemented issues'), ['#3']);
        assert.deepEqual(section(scope, 'Skipped issues'), ['#2']);
    });

    test('a complete epic has no partial wording', () => {
        const epic = context(['merged', 'skipped', 'merged']);
        assert.equal(formatEpicReviewScope(epic), undefined);
        const prompt = promptFor(epic);
        for (const partialText of ['Partial epic review', 'partial epic review', 'not yet implemented', 'Not yet implemented', 'Scoping rule', 'EPIC REVIEW SCOPE']) {
            assert.ok(!prompt.includes(partialText), `no "${partialText}" in a complete epic's prompt`);
        }
    });

    test('a repeat review lists exactly the issues merged since the previously recorded review head', () => {
        const epic = context(['merged', 'merged', 'merged', 'pending', 'in_progress'], {
            previousReviewHeadSha: 'abcdef0123456789', previousReviewMergedIssues: [1],
        });
        const scope = formatEpicReviewScope(epic)!;
        assert.deepEqual(section(scope, 'Issues merged since the previous review'), ['#2', '#3']);
        assert.match(scopeText(scope), /\(head `abcdef012345`\)/);
        assert.match(scope.rules, /Concentrate this review on these issues and the seams they touch/);
    });

    test('a repeat review with nothing newly merged says so; an unrecorded previous set adds nothing', () => {
        const unchanged = formatEpicReviewScope(context(['merged', 'pending'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: [1] }))!;
        assert.match(unchanged.rules, /No plan issue was merged since the previous review/);
        const unknown = formatEpicReviewScope(context(['merged', 'pending'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: null }))!;
        assert.ok(!scopeText(unknown).includes('since the previous review'));
        // A complete epic's repeat review still concentrates on what changed since.
        const complete = formatEpicReviewScope(context(['merged', 'merged'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: [1] }))!;
        assert.deepEqual(section(complete, 'Issues merged since the previous review'), ['#2']);
        assert.ok(!scopeText(complete).includes('partial'));
    });

    test('the merged-since set is unknown without a previous review or its recorded set', () => {
        assert.equal(epicIssuesMergedSincePreviousReview(context(['merged'], { previousReviewHeadSha: 'h1' })), null);
        assert.equal(epicIssuesMergedSincePreviousReview(context(['merged'], { previousReviewMergedIssues: [1] })), null);
        assert.deepEqual(epicIssuesMergedSincePreviousReview(context(['merged', 'pending'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: [] }))!
            .map(item => item.issueNumber), [1]);
    });

    test('a large incomplete plan at a tight ceiling still runs, keeping the scope rules and compacting the issue lists', () => {
        // 400 issues with long titles: the titled lists alone are larger than the ceiling's room for them.
        const progress = Array.from({ length: 400 }, (_, index) => (index % 3 === 0 ? 'merged' : 'pending') as EpicReviewIssue['progress']);
        const epic = context(progress, { previousReviewHeadSha: 'abcdef0123456789', previousReviewMergedIssues: [1] });
        epic.issues = epic.issues.map(item => ({ ...item, title: `${item.title} ${'with a long descriptive plan title '.repeat(6)}`.trim() }));
        const scope = formatEpicReviewScope(epic)!;
        const options = promptOptions(epic);
        const rulesOnly = buildReviewPromptWithinBudget({ ...options, epicScopeIssues: '', epicScopeIssuesCompact: '', epicPlan: '',
            originalTaskSpec: '', prDiff: '' }, 10_000_000);
        // Room for the fixed instructions, the rules and the compact lists, but not the titled lists.
        const ceiling = rulesOnly.estimatedTokens + estimate(scope.compactIssues) + 200;
        assert.ok(estimate(scope.issues) > 2 * estimate(scope.compactIssues));
        // Rendered as fixed scope text (as before), the titled lists alone exhaust this ceiling.
        assert.throws(() => buildReviewPromptWithinBudget({ ...options, epicScope: scopeText(scope), epicScopeIssues: undefined }, ceiling),
            /PR review token budget too small/);

        const result = buildReviewPromptWithinBudget(options, ceiling);
        assert.ok(result.estimatedTokens <= ceiling);
        assert.ok(result.prompt.includes(scope.rules), 'the partial statement, scoping rule and repeat-review rule are kept whole');
        assert.ok(result.prompt.includes('the first line under the `## Overall Evaluation` heading must be exactly `Partial epic review: 134 of 400 issues merged` (keep the heading itself above it)'));
        assert.ok(result.truncatedSections.includes('epic review scope issue lists'));
        assert.ok(result.prompt.includes('Merged issues (134; judge only these): #1, #4, #7'), 'the lists are compacted to issue numbers');
        assert.ok(result.prompt.includes('Issues merged since the previous review of this epic pull request (head `abcdef012345`): #4, #7'));
        assert.ok(!result.prompt.includes('- #1 Issue 1 with a long descriptive'), 'the titles are dropped');
    });

    test('when even the compact issue lists do not fit, the remaining entries are omitted with a notice', () => {
        const progress = Array.from({ length: 2000 }, (_, index) => (index % 2 === 0 ? 'merged' : 'pending') as EpicReviewIssue['progress']);
        const epic = context(progress);
        const scope = formatEpicReviewScope(epic)!;
        const options = { ...promptOptions(epic), epicPlan: '', originalTaskSpec: '' };
        const rulesOnly = buildReviewPromptWithinBudget({ ...options, epicScopeIssues: '', epicScopeIssuesCompact: '', prDiff: '' }, 10_000_000);
        const ceiling = rulesOnly.estimatedTokens + Math.floor(estimate(scope.compactIssues) / 2);
        const result = buildReviewPromptWithinBudget(options, ceiling);
        assert.ok(result.estimatedTokens <= ceiling);
        assert.ok(result.prompt.includes(scope.rules));
        assert.ok(result.prompt.includes('Merged issues (1000; judge only these): #1, #3'));
        assert.ok(result.prompt.includes('[Further plan issues omitted to fit the PR review context budget; the scope rules above still apply to them.]'));
    });

    test('a non-epic prompt ignores epic scope options', () => {
        const prompt = buildReviewPrompt({ pullRequestNumber: 1, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'x',
            repoOwner: 'o', repoName: 'r', epicScope: 'scope', epicPartialLine: 'Partial epic review: 1 of 2 issues merged' });
        assert.ok(!prompt.includes('EPIC REVIEW SCOPE'));
        assert.ok(!prompt.includes('Partial epic review'));
    });
});
