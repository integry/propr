/**
 * Findings addressed since the previous review (issue #4040): collection from
 * ProPR's own fix summary comments, the prompt section and its fixed guidance,
 * budget trimming, and tolerance of reviews that omit the verdict lines.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClaudeCodeResponse } from '@propr/core';
import { ADDRESSED_FINDINGS_REVIEW_GUIDANCE, DECLINED_FINDINGS_REVIEW_GUIDANCE } from '@propr/shared';

process.env.PROPR_DEMO_MODE = 'true';
const { closeConnection } = await import('@propr/core');
after(closeConnection);
const { collectReviewAddressedFindings, formatReviewAddressedFindings, MAX_REVIEW_ADDRESSED_FINDINGS } = await import('../src/jobs/reviewAddressedFindings.js');
const { collectReviewDeclinedFindings } = await import('../src/jobs/reviewDeclinedFindings.js');
const { buildCompletionComment } = await import('../src/jobs/prCompletionComment.js');
const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { ReviewTokenEstimator } = await import('../src/jobs/reviewTokenEstimator.js');
const { parseStructuredReview, renderPublicReview } = await import('../src/jobs/reviewOutputParser.js');

const BOT = 'propr-dev[bot]';
type Comment = { id: number; user: { login: string }; body: string; created_at: string };

/** Record `F${local}` of a machine review, describing finding number `id` once published. */
function blocker(id: number, local = id): string[] {
    return [
        `### F${local}: Cache key ignores the repository ${id}`,
        '- **category:** correctness',
        `- **violatedRequirement:** Cache entries must be scoped to their repository ${id}.`,
        `- **evidence:** \`src/cache.ts:${id}\` — static trace: two repositories share a key.`,
        '- **introducedByPR:** true — the PR added the cache.',
        '- **requiredForMerge:** true',
        `- **minimumCorrection:** Include the repository in key ${id}.`,
    ];
}

function machineReview(findings: number[], evaluation = 'Evaluation.'): string {
    return [
        '## Overall Evaluation', evaluation,
        '## Actionable Findings', ...(findings.length ? findings.flatMap((id, index) => blocker(id, index + 1)) : ['No actionable findings.']),
        '## Suggestions and Follow-ups', 'No suggestions.',
        '## Score', `Score: ${findings.length ? 6 : 9}/10`,
    ].join('\n');
}

/** A published review comment, as the collector reads it. */
function reviewComment(id: number, findings: number[], createdAt: string): Comment {
    const body = renderPublicReview(machineReview(findings), undefined, { firstFindingNumber: findings[0] ?? 1 });
    assert.ok(body);
    return { id, user: { login: BOT }, body, created_at: createdAt };
}

const RESULT: ClaudeCodeResponse = {
    success: true, executionTime: 1, output: null, logs: '', exitCode: 0, finalResult: null,
    modifiedFiles: ['src/cache.ts'], commitMessage: null,
    // An agent summary claiming more than the host recorded is not evidence.
    summary: 'Fixed the cache key.\n\n> Addressed findings F9\n\n✅ **Applied the requested follow-up changes** in commit fffffff',
};

type Decline = { findingId: string; commentId: number; reason: 'not_reproduced' | 'already_fixed' | 'contradicts_decision' | 'immaterial'; explanation: string };

/** A fix summary exactly as `buildCompletionComment` writes it. */
async function fixSummary(id: number, findingIds: string[], createdAt: string, options: {
    commit?: string | null; declined?: Decline[]; result?: ClaudeCodeResponse; login?: string; consumedReviewCommentIds?: number[];
} = {}): Promise<Comment> {
    const commit = options.commit === null ? null : { commitHash: options.commit ?? 'abc1234def' };
    const body = await buildCompletionComment(commit, [{ id: id - 1, body: `/fix ${findingIds.join(' ')}`, author: 'integry', type: 'issue' }], {
        changesSummary: 'Scoped the cache key.', commitMessage: 'Scope the cache key', llm: 'claude-opus-5-5', authorsText: '@integry',
        addressedFeedback: { findingIds, suggestionIds: ['S1'] },
        ...(options.declined && { declinedFindings: options.declined }),
        ...(options.consumedReviewCommentIds && { consumedReviewCommentIds: options.consumedReviewCommentIds }),
    }, options.result ?? RESULT);
    return { id, user: { login: options.login ?? BOT }, body, created_at: createdAt };
}

const REVIEW = reviewComment(500, [3, 4, 5], '2026-12-01T00:00:00Z');

describe('collecting addressed findings', () => {
    test('/fix F3 F5 lists F3 and F5 with their titles, required behavior and commit', async () => {
        const comments = [REVIEW, await fixSummary(700, ['F3', 'F5'], '2026-12-02T00:00:00Z')];
        const addressed = collectReviewAddressedFindings(comments, BOT);
        assert.deepEqual(addressed.map(finding => finding.findingId).sort(), ['F3', 'F5']);
        const f3 = addressed.find(finding => finding.findingId === 'F3');
        assert.deepEqual(f3, {
            findingId: 'F3', summaryCommentId: 700, addressedAt: '2026-12-02T00:00:00Z', commit: 'abc1234',
            reviewCommentId: 500, title: 'Cache key ignores the repository 3', requiredBehavior: 'Cache entries must be scoped to their repository 3.',
        });
        const text = formatReviewAddressedFindings(addressed);
        assert.ok(text.includes('- **F3: Cache key ignores the repository 3** — addressed in commit abc1234 (review comment 500; fix summary comment 700)'));
        assert.ok(text.includes('  - Required behavior: Cache entries must be scoped to their repository 5.'));
        assert.ok(!text.includes('F9'), 'ids in the agent summary are not evidence');
        assert.ok(!text.includes('S1'), 'suggestions are not listed');
    });

    test('a finding the fix run declined is left out and stays in the declined section', async () => {
        const decline: Decline = { findingId: 'F4', commentId: 500, reason: 'not_reproduced', explanation: 'The keys already differ.' };
        const comments = [REVIEW, await fixSummary(700, ['F3', 'F4'], '2026-12-02T00:00:00Z', { declined: [decline] })];
        assert.ok(comments[1].body.includes('> Addressed finding F3 · declined F4'));
        assert.deepEqual(collectReviewAddressedFindings(comments, BOT).map(finding => finding.findingId), ['F3']);
        assert.deepEqual(collectReviewDeclinedFindings(comments, BOT).map(finding => finding.findingId), ['F4']);
    });

    test('a run that also consumed review comments lists its addressed findings, not the review-count line', async () => {
        const summary = await fixSummary(700, ['F3', 'F5'], '2026-12-02T00:00:00Z', { consumedReviewCommentIds: [500] });
        const lines = summary.body.split('\n');
        const countLine = lines.findIndex(line => line.startsWith('> Addressed 1 AI review comment (IDs: 500)'));
        assert.ok(countLine >= 0 && countLine < lines.findIndex(line => line.startsWith('> Addressed findings F3, F5')),
            'the review-count line comes first');
        const addressed = collectReviewAddressedFindings([REVIEW, summary], BOT);
        assert.deepEqual(addressed.map(finding => [finding.findingId, finding.commit]), [['F3', 'abc1234'], ['F5', 'abc1234']]);
    });

    test('a run that consumed review comments and declined its only finding still records the decline', async () => {
        const decline: Decline = { findingId: 'F3', commentId: 500, reason: 'immaterial', explanation: 'Never reached.' };
        const comments = [
            REVIEW,
            await fixSummary(700, ['F3'], '2026-12-02T00:00:00Z', { consumedReviewCommentIds: [500, 501] }),
            await fixSummary(710, ['F3'], '2026-12-02T01:00:00Z', { declined: [decline], consumedReviewCommentIds: [500, 501] }),
        ];
        assert.ok(comments[2].body.includes('> Addressed 2 AI review comments (IDs: 500, 501)'));
        assert.ok(comments[2].body.includes('> Addressed declined F3 · suggestion S1'));
        assert.deepEqual(collectReviewAddressedFindings(comments, BOT), []);
    });

    test('a finding declined earlier and addressed by a later run stays only in the declined section', async () => {
        const decline: Decline = { findingId: 'F3', commentId: 500, reason: 'not_reproduced', explanation: 'The keys already differ.' };
        const comments = [
            REVIEW,
            await fixSummary(700, ['F3'], '2026-12-02T00:00:00Z', { declined: [decline] }),
            await fixSummary(710, ['F3', 'F5'], '2026-12-02T01:00:00Z'),
        ];
        assert.deepEqual(collectReviewDeclinedFindings(comments, BOT).map(finding => finding.findingId), ['F3'], 'the decline is still listed');
        assert.deepEqual(collectReviewAddressedFindings(comments, BOT).map(finding => finding.findingId), ['F5']);
    });

    test('a finding a later partial run declined stays only in the declined section', async () => {
        const decline: Decline = { findingId: 'F3', commentId: 500, reason: 'already_fixed', explanation: 'Fixed in abc1234.' };
        const partial = await fixSummary(710, ['F3'], '2026-12-02T01:00:00Z', {
            declined: [decline], result: { ...RESULT, success: false, terminationReason: 'timeout' } as ClaudeCodeResponse,
        });
        assert.ok(partial.body.startsWith('⚠️'), 'not a completed run');
        const comments = [REVIEW, await fixSummary(700, ['F3', 'F5'], '2026-12-02T00:00:00Z'), partial];
        assert.deepEqual(collectReviewDeclinedFindings(comments, BOT).map(finding => finding.findingId), ['F3']);
        assert.deepEqual(collectReviewAddressedFindings(comments, BOT).map(finding => finding.findingId), ['F5']);
    });

    test('a finding a later run declined is left out', async () => {
        const decline: Decline = { findingId: 'F3', commentId: 500, reason: 'already_fixed', explanation: 'Fixed in abc1234.' };
        const comments = [
            REVIEW,
            await fixSummary(700, ['F3'], '2026-12-02T00:00:00Z'),
            await fixSummary(710, ['F3'], '2026-12-02T01:00:00Z', { declined: [decline] }),
        ];
        assert.deepEqual(collectReviewAddressedFindings(comments, BOT), []);
    });

    test('only fix runs posted after the previous review count', async () => {
        const comments = [
            REVIEW,
            await fixSummary(700, ['F3'], '2026-12-02T00:00:00Z'),
            reviewComment(800, [6], '2026-12-03T00:00:00Z'),
        ];
        assert.deepEqual(collectReviewAddressedFindings(comments, BOT), [], 'the fix was already reviewed');
        comments.push(await fixSummary(900, ['F6'], '2026-12-04T00:00:00Z'));
        const addressed = collectReviewAddressedFindings(comments, BOT);
        assert.deepEqual(addressed.map(finding => [finding.findingId, finding.reviewCommentId]), [['F6', 800]]);
    });

    test('several runs are listed newest first; a finding addressed twice keeps its latest run', async () => {
        const comments = [
            REVIEW,
            await fixSummary(700, ['F3', 'F4'], '2026-12-02T00:00:00Z', { commit: '1111111aaa' }),
            await fixSummary(710, ['F3'], '2026-12-02T01:00:00Z', { commit: '2222222bbb' }),
        ];
        const addressed = collectReviewAddressedFindings(comments, BOT);
        assert.deepEqual(addressed.map(finding => [finding.findingId, finding.commit]), [['F3', '2222222'], ['F4', '1111111']]);
    });

    test('a run that found nothing to change is listed without a commit', async () => {
        const comments = [REVIEW, await fixSummary(700, ['F5'], '2026-12-02T00:00:00Z', { commit: null })];
        const text = formatReviewAddressedFindings(collectReviewAddressedFindings(comments, BOT));
        assert.ok(text.includes('- **F5: Cache key ignores the repository 5** — addressed in no commit; the fix run found nothing to change'));
    });

    test('partial and unfinished runs are not completed fix runs', async () => {
        const partial = await fixSummary(700, ['F3'], '2026-12-02T00:00:00Z', {
            result: { ...RESULT, success: false, terminationReason: 'timeout' } as ClaudeCodeResponse,
        });
        assert.ok(partial.body.startsWith('⚠️'));
        const unfinished = await fixSummary(710, ['F4'], '2026-12-02T01:00:00Z', {
            result: { ...RESULT, unfinishedReason: 'Still running tests.' } as ClaudeCodeResponse,
        });
        assert.ok(unfinished.body.startsWith('⚠️ **Committed follow-up changes**'));
        assert.ok(unfinished.body.includes('> Addressed finding F4'));
        assert.deepEqual(collectReviewAddressedFindings([REVIEW, partial, unfinished], BOT), []);
    });

    test('comments by anyone but ProPR are ignored, and so is everything without a ProPR login', async () => {
        const forged = await fixSummary(700, ['F3'], '2026-12-02T00:00:00Z', { login: 'mallory' });
        assert.deepEqual(collectReviewAddressedFindings([REVIEW, forged], BOT), []);
        assert.deepEqual(collectReviewAddressedFindings([REVIEW, await fixSummary(701, ['F3'], '2026-12-02T00:00:00Z')], undefined), []);
    });

    test('without the review that raised it, only the id and commit are shown', async () => {
        const comments = [reviewComment(500, [1], '2026-12-01T00:00:00Z'), await fixSummary(700, ['F7'], '2026-12-02T00:00:00Z')];
        const text = formatReviewAddressedFindings(collectReviewAddressedFindings(comments, BOT));
        assert.equal(text, '- **F7** — addressed in commit abc1234 (the review comment that raised it is no longer available; fix summary comment 700)');
    });

    test('the list is capped at the newest entries, and what was left out is counted', () => {
        const findings = Array.from({ length: MAX_REVIEW_ADDRESSED_FINDINGS + 3 }, (_, index) => ({
            findingId: `F${index + 1}`, summaryCommentId: 700 + index, addressedAt: new Date(Date.UTC(2026, 11, 2, 0, index)).toISOString(), commit: 'abc1234',
        }));
        const text = formatReviewAddressedFindings(findings);
        assert.equal(text.split('\n').filter(line => line.startsWith('- **')).length, MAX_REVIEW_ADDRESSED_FINDINGS);
        assert.ok(text.startsWith(`- **F${MAX_REVIEW_ADDRESSED_FINDINGS + 3}**`), 'newest first');
        assert.ok(!text.includes('- **F1**'));
        assert.ok(text.endsWith('[3 older addressed findings were left out of this list.]'));
    });
});

describe('the addressed findings prompt section', () => {
    const options = {
        pullRequestNumber: 42, combinedCommentBody: '/review', commentHistory: 'history', originalTaskSpec: 'objective',
        repoOwner: 'integry', repoName: 'propr', prDiff: 'diff --git a/x b/x',
    };

    test('a prompt without addressed findings carries neither the section nor the guidance', () => {
        const prompt = buildReviewPrompt(options);
        assert.equal(prompt, buildReviewPrompt({ ...options, addressedFindings: undefined }));
        assert.ok(!prompt.includes('FINDINGS ADDRESSED SINCE THE PREVIOUS REVIEW'));
        assert.ok(!prompt.includes(ADDRESSED_FINDINGS_REVIEW_GUIDANCE));
    });

    test('the declined section and its guidance are unchanged beside the addressed section', () => {
        const declinedFindings = '- **F4** — declined as `immaterial`';
        const withoutAddressed = buildReviewPrompt({ ...options, declinedFindings });
        const withAddressed = buildReviewPrompt({ ...options, declinedFindings, addressedFindings: '- **F3** — addressed in commit abc1234' });
        const declinedSection = '**DECLINED FINDINGS (declined by fix runs on this pull request; see the rules in your task below):**\n- **F4** — declined as `immaterial`\n';
        for (const prompt of [withoutAddressed, withAddressed]) {
            assert.ok(prompt.includes(declinedSection));
            assert.ok(prompt.includes(DECLINED_FINDINGS_REVIEW_GUIDANCE));
        }
        assert.ok(withAddressed.indexOf(DECLINED_FINDINGS_REVIEW_GUIDANCE) < withAddressed.indexOf(ADDRESSED_FINDINGS_REVIEW_GUIDANCE));
        assert.equal(withAddressed.indexOf('F3'), withAddressed.indexOf('- **F3** — addressed in commit abc1234') + 4, 'F3 is only in the addressed section');
    });

    for (const reviewPromptOverride of ['', 'Operator guidance: be brief.']) {
        test(`the section and the fixed guidance are present ${reviewPromptOverride ? 'with' : 'without'} a pr_review_prompt override`, () => {
            const prompt = buildReviewPrompt({ ...options, reviewPromptOverride, addressedFindings: '- **F3** — addressed in commit abc1234' });
            assert.ok(prompt.includes('**FINDINGS ADDRESSED SINCE THE PREVIOUS REVIEW (reported as addressed by completed fix runs; give a verdict on each as your task below requires):**\n- **F3** — addressed in commit abc1234'));
            assert.ok(prompt.includes(ADDRESSED_FINDINGS_REVIEW_GUIDANCE));
            assert.ok(prompt.indexOf('**FINDINGS ADDRESSED') < prompt.indexOf('**YOUR TASK:**'));
        });
    }

    test('the guidance asks for one verdict line per finding and re-raising with reraises', () => {
        for (const verdict of ['`fixed`', '`not fixed`', '`could not check`']) assert.ok(ADDRESSED_FINDINGS_REVIEW_GUIDANCE.includes(verdict));
        assert.ok(ADDRESSED_FINDINGS_REVIEW_GUIDANCE.includes('In the Overall Evaluation, give one line per listed finding'));
        assert.ok(ADDRESSED_FINDINGS_REVIEW_GUIDANCE.includes('- **reraises:** F3'));
        assert.ok(ADDRESSED_FINDINGS_REVIEW_GUIDANCE.includes('not in the material supplied to this review'));
    });

    test('the budget counts the section and trims it before the objective, keeping the guidance', () => {
        const estimator = new ReviewTokenEstimator('generic-calibrated');
        const addressedFindings = Array.from({ length: 30 }, (_, index) => `- **F${index + 1}** — addressed in commit abc1234\n  - Required behavior: ${'behavior '.repeat(80)}`).join('\n');
        const objective = 'objective '.repeat(400);
        const input = { ...options, originalTaskSpec: objective, addressedFindings, commentHistory: '' };
        const full = buildReviewPromptWithinBudget(input, 1_000_000, '', { estimator });
        assert.ok(full.sectionTokens.addressedFindings > 0, 'the section is counted');
        assert.ok(full.prompt.includes(addressedFindings));

        const ceiling = full.estimatedTokens - Math.floor(full.sectionTokens.addressedFindings / 2);
        const trimmed = buildReviewPromptWithinBudget(input, ceiling, '', { estimator });
        assert.ok(trimmed.estimatedTokens <= ceiling);
        assert.ok(trimmed.truncatedSections.includes('findings addressed since the previous review'));
        assert.ok(!trimmed.truncatedSections.includes('original PR objective'));
        assert.ok(trimmed.prompt.includes(ADDRESSED_FINDINGS_REVIEW_GUIDANCE));

        const emptied = buildReviewPromptWithinBudget(input, full.estimatedTokens - full.sectionTokens.addressedFindings - 10, '', { estimator });
        assert.ok(emptied.prompt.includes('[Addressed findings omitted to fit the PR review context budget.]'));
        assert.ok(emptied.prompt.includes(ADDRESSED_FINDINGS_REVIEW_GUIDANCE));
    });
});

describe('verdict lines are not enforced', () => {
    test('a review without verdict lines parses and is scored; one with them and a re-raise parses too', () => {
        const without = parseStructuredReview(machineReview([], 'Looks good.'));
        assert.equal(without.status, 'valid_clean');
        assert.equal(without.score, 9);

        const reraised = machineReview([1], 'F3: fixed\nF5: not fixed — raised again as F1.').replace(
            '- **minimumCorrection:** Include the repository in key 1.', '- **minimumCorrection:** Include the repository in key 1.\n- **reraises:** F5');
        const parsed = parseStructuredReview(reraised);
        assert.equal(parsed.status, 'valid_with_blockers');
        assert.equal(parsed.actionableFindings[0].reraises, 'F5');
    });
});
