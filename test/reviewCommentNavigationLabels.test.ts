import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import type { ReviewAssignment } from '../src/jobs/prReviewRunner.js';
import { buildReviewComment, buildReviewErrorComment, extractReviewModel, isErrorReviewComment } from '../src/jobs/reviewCommentFormatter.js';
import { buildReviewCommentWithReservedRecordRanges } from '../src/jobs/reviewFindingNumberAllocator.js';
import { buildReviewCompletionCommentBody } from '../src/jobs/reviewCompletionComment.js';
import { parseStructuredReview } from '../src/jobs/reviewOutputParser.js';

after(async () => closeConnection());

const taskUrl = 'https://propr.example/tasks?task=review.fixture';
const review = ['## Overall Evaluation', 'Ready to merge.', '## Actionable Findings', 'No actionable findings.', '## Suggestions and Follow-ups', 'No suggestions.', '## Score', 'Score: 9/10'].join('\n');
const claude: ReviewAssignment = { agentAlias: 'claude', model: 'claude-opus-5-5', label: 'claude:claude-opus-5-5' };
const cases: Array<{ assignment: ReviewAssignment; reported: string; expected: string; failedName: string }> = [
    { assignment: claude, reported: claude.model, expected: 'Claude Opus 5.5', failedName: 'Claude Opus 5.5' },
    { assignment: { ...claude, label: 'opus55' }, reported: 'opus55', expected: 'Claude Opus 5.5', failedName: 'Claude Opus 5.5' },
    { assignment: { ...claude, label: 'my-custom-reviewer' }, reported: claude.model, expected: 'Claude Opus 5.5', failedName: 'Claude Opus 5.5' },
    { assignment: { agentAlias: 'review-pool', model: 'quality-tier', label: 'review-pool:quality-tier', synthetic: true, physicalAgentAlias: 'claude', physicalModel: claude.model }, reported: claude.model, expected: 'Claude Opus 5.5 (via Review Pool)', failedName: 'Claude Opus 5.5 (via Review Pool)' },
    { assignment: { agentAlias: 'review-pool', model: 'quality-tier', label: 'review-pool:quality-tier', synthetic: true, physicalAgentAlias: 'claude', physicalModel: claude.model }, reported: 'claude:claude-opus-5-5', expected: 'Claude Opus 5.5 (via Review Pool)', failedName: 'Claude Opus 5.5 (via Review Pool)' },
    { assignment: { agentAlias: 'local', model: 'vendor/experimental-checker', label: 'llm-experimental' }, reported: 'vendor/experimental-checker', expected: 'Experimental Checker', failedName: 'Experimental Checker' },
    { assignment: claude, reported: 'gpt-6.3-astra', expected: 'GPT-6.3 Astra', failedName: 'Claude Opus 5.5' },
];

test('review success, invalid output and error headings display resolved human names without changing machine model IDs', () => {
    for (const { assignment, reported, expected, failedName } of cases) {
        const result = { response: review, success: true, modelUsed: reported, executionTimeMs: 1000 };
        const plain = buildReviewComment(assignment, result);
        const badged = buildReviewComment(assignment, result, taskUrl);
        const invalid = buildReviewComment(assignment, { ...result, response: '' }, taskUrl);
        const failed = buildReviewErrorComment(assignment, 'Provider failed', taskUrl);
        for (const [body, name, model] of [[badged, expected, reported], [invalid, expected, reported], [failed, failedName, assignment.model]] as const) {
            assert.ok(body.startsWith(`## 🔍 AI Code Review — ${name} <a href="${taskUrl}">`), body.split('\n')[0]);
            assert.equal(body.split(taskUrl).length - 1, 1);
            assert.ok(body.split('\n')[0].includes('alt="View in ProPR"'));
            assert.equal(extractReviewModel(body), model);
            assert.doesNotMatch(body, /\[View Task(?: Details| Execution)?\]\(/i);
        }
        assert.ok(badged.includes(`* **Model:** ${expected}\n`));
        assert.deepEqual(parseStructuredReview(badged), parseStructuredReview(plain));
        assert.ok(isErrorReviewComment(invalid));
        assert.ok(isErrorReviewComment(failed));
        assert.equal(extractReviewModel(buildReviewErrorComment(assignment, 'Provider failed')), assignment.model);
        assert.ok(!buildReviewErrorComment(assignment, 'Provider failed', 'javascript:alert(1)').includes('<picture>'));
    }
});

test('failed provider result uses the actual reserved-renderer error path and the parent preserves distinct review links', async () => {
    const failure = { response: '', success: false, modelUsed: claude.model, error: 'Provider failed', executionTimeMs: 0 };
    const rendered = await buildReviewCommentWithReservedRecordRanges(claude, failure, taskUrl, {
        redisClient: { eval: async () => { throw new Error('Failure must not allocate a finding'); } } as never,
        issueRef: { repoOwner: 'acme', repoName: 'repo', pullRequestNumber: 1 }, observedNextFindingNumber: 1, observedNextSuggestionNumber: 1,
    });
    assert.equal(rendered.findingCount, 0);
    assert.equal(rendered.suggestionCount, 0);
    assert.ok(rendered.reviewCommentBody.startsWith(`## 🔍 AI Code Review — Claude Opus 5.5 <a href="${taskUrl}">`));
    const commentUrl = 'https://github.com/acme/repo/pull/1#issuecomment-42';
    const body = buildReviewCompletionCommentBody([{ assignment: claude, analysisResult: failure, commentBody: rendered.reviewCommentBody, commentUrl }], { authorsText: '@octo', taskUrl });
    assert.match(body.split('\n')[0], /^⚠️ \*\*AI Code Review Complete\*\* requested by @octo <a/);
    assert.ok(body.includes(`[Claude Opus 5.5](${commentUrl}) (failed)`));
    assert.equal(body.split(taskUrl).length - 1, 1);
    assert.equal(body.split(commentUrl).length - 1, 1);
});
