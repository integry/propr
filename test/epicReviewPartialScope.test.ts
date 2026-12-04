/**
 * Partial epic reviews (issue #4003): an epic PR reviewed while some plan
 * issues are pending or in progress is scoped to its merged issues, a repeat
 * review concentrates on the issues merged since the previous one, and the
 * scores of a partial review never reach the goal.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EpicReviewContext, EpicReviewIssue } from '@propr/core';

const { buildReviewPrompt } = await import('../src/jobs/reviewPromptBuilder.js');
const { buildEpicReviewObjective, epicIssuesMergedSincePreviousReview, formatEpicReviewPlan, formatEpicReviewScope, partialEpicReviewLine } = await import('../src/jobs/epicReviewPrompt.js');

const issue = (issueNumber: number, progress: EpicReviewIssue['progress']): EpicReviewIssue => ({
    issueNumber, title: `Issue ${issueNumber}`, body: `Body ${issueNumber}`, dependsOn: [], prNumber: progress === 'pending' ? null : issueNumber + 100,
    progress, review: null,
});

function context(progress: Array<EpicReviewIssue['progress']>, overrides: Partial<EpicReviewContext> = {}): EpicReviewContext {
    const issues = progress.map((state, index) => issue(index + 1, state));
    return {
        repository: 'integry/propr', prNumber: 900, epicBranch: '1-epic-plan-abc', headSha: 'head-2',
        plan: { draftId: 'draft-1', name: 'Epic' }, executionMode: 'sequential', issues,
        complete: issues.every(item => item.progress === 'merged' || item.progress === 'skipped'),
        previousReviewHeadSha: null, previousReviewMergedIssues: null, ...overrides,
    };
}

function promptFor(epic: EpicReviewContext): string {
    const partial = !epic.complete;
    return buildReviewPrompt({
        pullRequestNumber: 900, combinedCommentBody: '/review', commentHistory: '', repoOwner: 'integry', repoName: 'propr',
        originalTaskSpec: buildEpicReviewObjective(epic), epicPlan: formatEpicReviewPlan(epic),
        epicScope: formatEpicReviewScope(epic), ...(partial && { epicPartialLine: partialEpicReviewLine(epic) }),
        prDiff: 'diff --git a/x b/x',
    });
}

const section = (scope: string, heading: string): string[] => {
    const block = scope.split('\n\n').find(part => part.startsWith(heading)) ?? '';
    return block.split('\n').filter(line => line.startsWith('- #')).map(line => line.split(' ')[1]);
};

describe('partial epic review scope', () => {
    test('3 of 5 merged: the prompt lists 3 merged and 2 not yet implemented issues with the scoping rule', () => {
        const epic = context(['merged', 'merged', 'in_progress', 'merged', 'pending']);
        const scope = formatEpicReviewScope(epic)!;
        assert.deepEqual(section(scope, 'Merged issues'), ['#1', '#2', '#4']);
        assert.deepEqual(section(scope, 'Not yet implemented issues'), ['#3', '#5']);
        assert.match(scope, /Scoping rule: judge only the merged issues\. Work that a not-yet-implemented issue will add — a missing consumer, a stub it will fill, an interface nothing uses yet — is never a finding\./);
        assert.match(scope, /only as an S# suggestion, and only when the merged code already contradicts what the plan says that issue needs/);
        const prompt = promptFor(epic);
        assert.ok(prompt.includes('**EPIC REVIEW SCOPE (which plan issues this review judges):**'));
        assert.ok(prompt.includes('the first line of the Overall Evaluation must be exactly `Partial epic review: 3 of 5 issues merged`'));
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
        assert.match(scope, /\(head `abcdef012345`\)/);
        assert.match(scope, /Concentrate this review on these issues and the seams they touch/);
    });

    test('a repeat review with nothing newly merged says so; an unrecorded previous set adds nothing', () => {
        const unchanged = formatEpicReviewScope(context(['merged', 'pending'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: [1] }))!;
        assert.match(unchanged, /No plan issue was merged since the previous review/);
        const unknown = formatEpicReviewScope(context(['merged', 'pending'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: null }))!;
        assert.ok(!unknown.includes('since the previous review'));
        // A complete epic's repeat review still concentrates on what changed since.
        const complete = formatEpicReviewScope(context(['merged', 'merged'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: [1] }))!;
        assert.deepEqual(section(complete, 'Issues merged since the previous review'), ['#2']);
        assert.ok(!complete.includes('partial'));
    });

    test('the merged-since set is unknown without a previous review or its recorded set', () => {
        assert.equal(epicIssuesMergedSincePreviousReview(context(['merged'], { previousReviewHeadSha: 'h1' })), null);
        assert.equal(epicIssuesMergedSincePreviousReview(context(['merged'], { previousReviewMergedIssues: [1] })), null);
        assert.deepEqual(epicIssuesMergedSincePreviousReview(context(['merged', 'pending'], { previousReviewHeadSha: 'h1', previousReviewMergedIssues: [] }))!
            .map(item => item.issueNumber), [1]);
    });

    test('a non-epic prompt ignores epic scope options', () => {
        const prompt = buildReviewPrompt({ pullRequestNumber: 1, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'x',
            repoOwner: 'o', repoName: 'r', epicScope: 'scope', epicPartialLine: 'Partial epic review: 1 of 2 issues merged' });
        assert.ok(!prompt.includes('EPIC REVIEW SCOPE'));
        assert.ok(!prompt.includes('Partial epic review'));
    });
});
