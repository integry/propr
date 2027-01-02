/**
 * Declined findings shown to the reviewer (issue #4015): collection from
 * ProPR's own fix summary comments, the prompt section and its fixed
 * guidance, budget trimming, and the optional `reraises` record field.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DECLINED_FINDINGS_REVIEW_GUIDANCE } from '@propr/shared';

const { collectReviewDeclinedFindings, formatReviewDeclinedFindings, MAX_REVIEW_DECLINED_FINDINGS } = await import('../src/jobs/reviewDeclinedFindings.js');
const { buildDeclinedFindingsSection } = await import('../src/jobs/reviewFindingDeclines.js');
const { buildDeclinedFindingMarkers } = await import('../src/shared/workEvidenceMarker.js');
const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { ReviewTokenEstimator } = await import('../src/jobs/reviewTokenEstimator.js');
const { parseStructuredReview, renderPublicReview } = await import('../src/jobs/reviewOutputParser.js');
const { collectFollowupRequestEvidence } = await import('../src/jobs/reviewFollowupRequests.js');
const { closeConnection } = await import('@propr/core');
after(closeConnection);
const { acceptedRequestDigest, buildAcceptedRequestMarkers } = await import('../src/shared/workEvidenceMarker.js');

const BOT = 'propr-dev[bot]';
const REVIEW_COMMENT_ID = 500;

function machineReview(records: string[][], score = 6): string {
    return [
        '## Overall Evaluation', 'Evaluation.',
        '## Actionable Findings', ...(records.length ? records.flat() : ['No actionable findings.']),
        '## Suggestions and Follow-ups', 'No suggestions.',
        '## Score', `Score: ${score}/10`,
    ].join('\n');
}

function blocker(id: number, extra: string[] = []): string[] {
    return [
        `### F${id}: Cache key ignores the repository ${id}`,
        '- **category:** correctness',
        `- **violatedRequirement:** Cache entries must be scoped to their repository ${id}.`,
        `- **evidence:** \`src/cache.ts:${id}\` — static trace: two repositories share a key.`,
        '- **introducedByPR:** true — the PR added the cache.',
        '- **requiredForMerge:** true',
        `- **minimumCorrection:** Include the repository in key ${id}.`,
        ...extra,
    ];
}

/** The published review comment: the public form the gatherer and this collector read. */
function reviewComment(id = REVIEW_COMMENT_ID, findings = [1, 2, 3]) {
    const body = renderPublicReview(machineReview(findings.map(n => blocker(n))), undefined, { firstFindingNumber: findings[0] });
    assert.ok(body);
    return { id, user: { login: BOT }, body, created_at: '2026-12-01T00:00:00Z' };
}

type Decline = { findingId: string; commentId: number; reason: 'not_reproduced' | 'already_fixed' | 'contradicts_decision' | 'immaterial'; explanation: string };

/** A fix summary comment as `buildCompletionComment` writes it: the section in the body, the markers in the footer. */
function fixSummary(id: number, declines: Decline[], options: { login?: string; createdAt?: string; editSection?: (section: string) => string } = {}) {
    const section = buildDeclinedFindingsSection(declines);
    const edited = options.editSection ? options.editSection(section) : section;
    return {
        id,
        user: { login: options.login ?? BOT },
        body: `✅ **Changes committed**\n\n## Summary of Changes\n\nFixed F1.\n\n${edited}---\n_Processing comment ID: 600_\n<!-- propr:work-evidence phase=completed trigger-comment-ids=600 -->\n${buildDeclinedFindingMarkers(declines)}`,
        created_at: options.createdAt ?? '2026-12-02T00:00:00Z',
    };
}

const F3_DECLINE: Decline = { findingId: 'F3', commentId: REVIEW_COMMENT_ID, reason: 'not_reproduced', explanation: 'Ran the cache test with two repositories; the keys differ.' };

describe('collecting declined findings', () => {
    test('a decline with its marker and section item is joined with the original finding', () => {
        const declines = collectReviewDeclinedFindings([reviewComment(), fixSummary(700, [F3_DECLINE])], BOT);
        assert.deepEqual(declines, [{
            findingId: 'F3', reviewCommentId: REVIEW_COMMENT_ID, summaryCommentId: 700, declinedAt: '2026-12-02T00:00:00Z',
            reason: 'not_reproduced', explanation: F3_DECLINE.explanation,
            title: 'Cache key ignores the repository 3', requiredBehavior: 'Cache entries must be scoped to their repository 3.',
        }]);
        const text = formatReviewDeclinedFindings(declines);
        assert.ok(text.includes('- **F3: Cache key ignores the repository 3** — declined as `not_reproduced` (review comment 500; fix summary comment 700)'));
        assert.ok(text.includes('  - Required behavior: Cache entries must be scoped to their repository 3.'));
        assert.ok(text.includes(`  - Fix agent's explanation: ${F3_DECLINE.explanation}`));
    });

    test('a decline whose section item was deleted is dropped; an edited explanation is used as edited', () => {
        const f2: Decline = { ...F3_DECLINE, findingId: 'F2', reason: 'immaterial', explanation: 'Only reachable from a debug flag.' };
        const withdrawn = fixSummary(700, [f2, F3_DECLINE], {
            editSection: section => section.split('\n').filter(line => !line.startsWith('- **F2**'))
                .join('\n').replace(F3_DECLINE.explanation, 'Edited: the keys differ.'),
        });
        const declines = collectReviewDeclinedFindings([reviewComment(), withdrawn], BOT);
        assert.deepEqual(declines.map(decline => [decline.findingId, decline.explanation]), [['F3', 'Edited: the keys differ.']]);

        const sectionRemoved = fixSummary(701, [F3_DECLINE], { editSection: () => '' });
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), sectionRemoved], BOT), []);
    });

    test('a decline whose explanation is empty or the old placeholder gets no protection from the reviewer', () => {
        const f2: Decline = { ...F3_DECLINE, findingId: 'F2', reason: 'immaterial', explanation: 'Only reachable from a debug flag.' };
        const emptied = fixSummary(700, [f2, F3_DECLINE], {
            editSection: section => section.replace(F3_DECLINE.explanation, '').replace(f2.explanation, 'No explanation was given.'),
        });
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), emptied], BOT), []);
        assert.ok(!buildDeclinedFindingsSection([{ ...F3_DECLINE, explanation: '' }]).includes('No explanation was given'));
    });

    test('withdrawing a middle decline by blanking its line keeps the declines after it', () => {
        const f1: Decline = { ...F3_DECLINE, findingId: 'F1', reason: 'immaterial', explanation: 'Only reachable from a debug flag.' };
        const f2: Decline = { ...F3_DECLINE, findingId: 'F2', reason: 'already_fixed', explanation: 'Fixed by the earlier commit.' };
        const blanked = fixSummary(700, [f1, f2, F3_DECLINE], {
            editSection: section => section.split('\n').map(line => line.startsWith('- **F2**') ? '' : line).join('\n'),
        });
        assert.ok(/- \*\*F1\*\*[^\n]*\n\n- \*\*F3\*\*/.test(blanked.body), 'a blank line separates F1 and F3');
        const declines = collectReviewDeclinedFindings([reviewComment(), blanked], BOT);
        assert.deepEqual(declines.map(decline => [decline.findingId, decline.explanation]), [
            ['F1', f1.explanation],
            ['F3', F3_DECLINE.explanation],
        ]);
    });

    test('a multiline edited explanation is kept whole and the declines after it are still read', () => {
        const f2: Decline = { ...F3_DECLINE, findingId: 'F2', reason: 'immaterial', explanation: 'Only reachable from a debug flag.' };
        const multiline = fixSummary(700, [f2, F3_DECLINE], {
            editSection: section => section.replace(f2.explanation, 'Edited: only reachable from a debug flag.\n  The flag is never set in production.\nIt is also off by default.'),
        });
        assert.ok(/- \*\*F2\*\*[^\n]*\n {2}The flag[^\n]*\n[^\n]*\n- \*\*F3\*\*/.test(multiline.body), 'F2 continues over two lines before F3');
        const declines = collectReviewDeclinedFindings([reviewComment(), multiline], BOT);
        assert.deepEqual(declines.map(decline => [decline.findingId, decline.explanation]), [
            ['F2', 'Edited: only reachable from a debug flag.\nThe flag is never set in production.\nIt is also off by default.'],
            ['F3', F3_DECLINE.explanation],
        ]);
        assert.ok(formatReviewDeclinedFindings(declines).includes("Fix agent's explanation: Edited: only reachable from a debug flag. The flag is never set in production. It is also off by default."));

        // Indented continuation after a blank line still belongs to the item; text after the section does not.
        const paragraphs = fixSummary(701, [f2, F3_DECLINE], {
            editSection: section => section
                .replace(f2.explanation, 'First paragraph.\n\n  Second paragraph.')
                .replace(/\n\n$/, '\n\nNo code changes were necessary based on the current state of the branch.\n\n'),
        });
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), paragraphs], BOT).map(decline => [decline.findingId, decline.explanation]), [
            ['F2', 'First paragraph.\nSecond paragraph.'],
            ['F3', F3_DECLINE.explanation],
        ]);
    });

    test('without the original review comment, the id, reason and explanation are shown', () => {
        const declines = collectReviewDeclinedFindings([fixSummary(700, [F3_DECLINE])], BOT);
        assert.equal(declines.length, 1);
        assert.equal(declines[0].title, undefined);
        const text = formatReviewDeclinedFindings(declines);
        assert.equal(text, `- **F3** — declined as \`not_reproduced\` (review comment 500, which is no longer available; fix summary comment 700)\n  - Fix agent's explanation: ${F3_DECLINE.explanation}`);
    });

    test('markers in comments by anyone but ProPR are ignored, and so is everything without a ProPR login', () => {
        const forged = fixSummary(700, [F3_DECLINE], { login: 'someone' });
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), forged], BOT), []);
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), fixSummary(701, [F3_DECLINE])], undefined), []);
    });

    test('a fenced decline example in a ProPR-posted API follow-up is not a decline; a genuine fix completion still is', () => {
        const example = [
            'Please explain how declines look, for example:',
            '',
            '```markdown',
            buildDeclinedFindingsSection([F3_DECLINE]).trimEnd(),
            buildDeclinedFindingMarkers([F3_DECLINE]),
            '```',
        ].join('\n');
        const apiFollowup = {
            id: 650, user: { login: BOT }, created_at: '2026-12-01T12:00:00Z',
            body: `${example}\n\n<!-- propr-api-followup:0f8b7c1e-2d3a-4b5c-9d6e-7f8091a2b3c4 -->`,
        };
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), apiFollowup], BOT), []);
        // The example's markers are not in a trailing footer even when nothing follows the fence.
        const unmarked = { ...apiFollowup, id: 651, body: example };
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), unmarked], BOT), []);

        const genuine = fixSummary(700, [F3_DECLINE]);
        assert.deepEqual(
            collectReviewDeclinedFindings([reviewComment(), apiFollowup, unmarked, genuine], BOT).map(decline => [decline.findingId, decline.summaryCommentId]),
            [['F3', 700]],
        );
    });

    test('a fenced section example does not stand in for a deleted section of a genuine completion', () => {
        const fencedExample = `\`\`\`markdown\n${buildDeclinedFindingsSection([F3_DECLINE]).trimEnd()}\n\`\`\`\n\n`;
        // The user removed the real section; only the summary's fenced example and the footer marker remain.
        const withdrawn = fixSummary(700, [F3_DECLINE], { editSection: () => fencedExample });
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), withdrawn], BOT), []);
        // With the real section still present after the example, the decline counts.
        const kept = fixSummary(701, [F3_DECLINE], { editSection: section => `${fencedExample}${section}` });
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), kept], BOT).map(decline => decline.summaryCommentId), [701]);
    });

    test('decline markers outside the trailing completion footer are ignored', () => {
        const genuine = fixSummary(700, [F3_DECLINE]);
        const trailingText = { ...genuine, body: `${genuine.body}\n\nEdited afterwards.` };
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), trailingText], BOT), []);
    });

    test('a PR without declines yields no section', () => {
        const plain = { id: 700, user: { login: BOT }, body: '✅ **Changes committed**\n<!-- propr:work-evidence phase=completed trigger-comment-ids=600 -->', created_at: '2026-12-02T00:00:00Z' };
        assert.deepEqual(collectReviewDeclinedFindings([reviewComment(), plain], BOT), []);
        assert.equal(formatReviewDeclinedFindings([]), '');
    });

    test('the list is capped, each entry is truncated, and what was left out is counted', () => {
        const count = MAX_REVIEW_DECLINED_FINDINGS + 5;
        const summaries = Array.from({ length: count }, (_, index) => fixSummary(1000 + index, [{
            findingId: `F${index + 1}`, commentId: 9999, reason: 'immaterial', explanation: 'x'.repeat(5000),
        }], { createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString() }));
        const declines = collectReviewDeclinedFindings(summaries, BOT);
        assert.equal(declines.length, count);
        const text = formatReviewDeclinedFindings(declines);
        assert.equal(text.split('\n').filter(line => line.startsWith('- **F')).length, MAX_REVIEW_DECLINED_FINDINGS);
        assert.ok(!text.includes('- **F1**'), 'the oldest declines are the ones left out');
        assert.ok(text.includes(`- **F${count}**`));
        assert.ok(text.endsWith('[5 older declined findings were left out of this list.]'));
        assert.ok(text.split('\n').every(line => line.length < 1000), 'each explanation is truncated');
    });
});

test('decline markers after the completion footer keep an authorized follow-up request bound', () => {
    const request = { id: 600, user: { login: 'integry' }, body: 'Rename the flag to --strict.', created_at: '2026-12-01T12:00:00Z' };
    const summary = fixSummary(700, [F3_DECLINE]);
    summary.body = summary.body.replace('trigger-comment-ids=600 -->', `trigger-comment-ids=600 -->\n${buildAcceptedRequestMarkers([{ id: 600, acceptedBodySha256: acceptedRequestDigest(request.body) }])}`);
    const { requests } = collectFollowupRequestEvidence([request, summary], BOT);
    assert.deepEqual(requests.map(found => found.commentId), [600]);
});

describe('the declined findings prompt section', () => {
    const options = {
        pullRequestNumber: 42, combinedCommentBody: '/review', commentHistory: 'history', originalTaskSpec: 'objective',
        repoOwner: 'integry', repoName: 'propr', prDiff: 'diff --git a/x b/x',
    };

    test('a prompt without declines carries neither the section nor the guidance', () => {
        const prompt = buildReviewPrompt(options);
        assert.equal(prompt, buildReviewPrompt({ ...options, declinedFindings: undefined }));
        assert.ok(!prompt.includes('DECLINED FINDINGS'));
        assert.ok(!prompt.includes(DECLINED_FINDINGS_REVIEW_GUIDANCE));
        assert.ok(!prompt.includes('reraises'));
    });

    test('a pinned prompt without declines is byte-identical to the one before declines were added', () => {
        // Digest of `buildReviewPrompt(options)` as rendered before issue #4015.
        const digest = createHash('sha256').update(buildReviewPrompt(options)).digest('hex');
        assert.equal(digest, PRE_DECLINES_PROMPT_SHA256);
    });

    for (const reviewPromptOverride of ['', 'Operator guidance: be brief.']) {
        test(`the section and the fixed guidance are present ${reviewPromptOverride ? 'with' : 'without'} a pr_review_prompt override`, () => {
            const prompt = buildReviewPrompt({ ...options, reviewPromptOverride, declinedFindings: '- **F3** — declined as `immaterial`' });
            assert.ok(prompt.includes('**DECLINED FINDINGS (declined by fix runs on this pull request; see the rules in your task below):**\n- **F3** — declined as `immaterial`'));
            assert.ok(prompt.includes(DECLINED_FINDINGS_REVIEW_GUIDANCE));
            assert.ok(prompt.indexOf('**DECLINED FINDINGS') < prompt.indexOf('**YOUR TASK:**'));
            if (reviewPromptOverride) assert.ok(prompt.indexOf(reviewPromptOverride) < prompt.indexOf(DECLINED_FINDINGS_REVIEW_GUIDANCE));
        });
    }

    test('the guidance binds every reason to the evidence that answers it', () => {
        for (const reason of ['not_reproduced', 'already_fixed', 'contradicts_decision', 'immaterial']) {
            assert.ok(DECLINED_FINDINGS_REVIEW_GUIDANCE.includes(`\`${reason}\``));
        }
        assert.ok(DECLINED_FINDINGS_REVIEW_GUIDANCE.includes('do not report it again, and do not lower the score for it'));
        assert.ok(DECLINED_FINDINGS_REVIEW_GUIDANCE.includes('- **reraises:** F3'));
        assert.ok(DECLINED_FINDINGS_REVIEW_GUIDANCE.includes('accepted or raised again'));
    });

    test('review prompt distinguishes unsupported missing-evidence declines from supported declines', () => {
        const prompt = buildReviewPrompt({ ...options, reviewPromptOverride: 'Operator guidance: be brief.', declinedFindings: '- **F3** — declined as `immaterial` because required data was unavailable.' });
        assert.match(prompt, /First check whether the explanation supplies the evidence required by its stated reason/);
        assert.match(prompt, /You may raise a supported decline again only with new evidence/);
        assert.match(prompt, /Missing access, required data or evidence is not a valid decline/);
        assert.match(prompt, /Reject an unsupported decline when the original finding still meets the actionable finding criteria on the current code/);
        assert.match(prompt, /raise the finding again with the current evidence and unmet requirement/);
        assert.match(prompt, /No new reproduction is required merely to establish that required verification is still missing/);
        assert.match(prompt, /Do not claim that an unperformed verification passed/);
    });

    test('the budget counts the section and trims it before the objective, keeping the guidance', () => {
        const estimator = new ReviewTokenEstimator('generic-calibrated');
        const declinedFindings = Array.from({ length: 30 }, (_, index) => `- **F${index + 1}** — declined as \`immaterial\`\n  - Fix agent's explanation: ${'reason '.repeat(80)}`).join('\n');
        const objective = 'objective '.repeat(400);
        const full = buildReviewPromptWithinBudget({ ...options, originalTaskSpec: objective, declinedFindings, commentHistory: '' }, 1_000_000, '', { estimator });
        assert.ok(full.sectionTokens.declinedFindings > 0, 'the section is counted');
        assert.ok(full.prompt.includes(declinedFindings));

        const ceiling = full.estimatedTokens - Math.floor(full.sectionTokens.declinedFindings / 2);
        const trimmed = buildReviewPromptWithinBudget({ ...options, originalTaskSpec: objective, declinedFindings, commentHistory: '' }, ceiling, '', { estimator });
        assert.ok(trimmed.estimatedTokens <= ceiling);
        assert.ok(trimmed.truncatedSections.includes('declined findings'));
        assert.ok(!trimmed.truncatedSections.includes('original PR objective'), 'the objective outlasts the declined findings');
        assert.ok(trimmed.prompt.includes(objective.trim()));
        assert.ok(trimmed.prompt.includes(DECLINED_FINDINGS_REVIEW_GUIDANCE));

        const emptied = buildReviewPromptWithinBudget({ ...options, originalTaskSpec: objective, declinedFindings, commentHistory: '' },
            full.estimatedTokens - full.sectionTokens.declinedFindings - 10, '', { estimator });
        assert.ok(emptied.prompt.includes('[Declined findings omitted to fit the PR review context budget; the rules for declined findings still apply.]'));
        assert.ok(emptied.prompt.includes(DECLINED_FINDINGS_REVIEW_GUIDANCE));
    });
});

describe('the reraises field', () => {
    test('a record with reraises parses, renders publicly and parses back', () => {
        const review = machineReview([blocker(1, ['- **reraises:** F3'])]);
        const parsed = parseStructuredReview(review);
        assert.equal(parsed.status, 'valid_with_blockers');
        assert.equal(parsed.actionableFindings[0].reraises, 'F3');

        const published = renderPublicReview(review, undefined, { firstFindingNumber: 9 });
        assert.ok(published?.includes('- **Reraises:** F3'));
        const republished = parseStructuredReview(published!);
        assert.equal(republished.actionableFindings[0].id, 'F9');
        assert.equal(republished.actionableFindings[0].reraises, 'F3');
    });

    test('a record without the field parses exactly as before', () => {
        const parsed = parseStructuredReview(machineReview([blocker(1)]));
        assert.equal(parsed.status, 'valid_with_blockers');
        assert.ok(!('reraises' in parsed.actionableFindings[0]));
        const published = renderPublicReview(machineReview([blocker(1)]));
        assert.ok(published && !published.includes('Reraises'));
        assert.ok(!('reraises' in parseStructuredReview(published).actionableFindings[0]));
    });

    test('a reraises value that does not name one finding makes the record invalid', () => {
        assert.equal(parseStructuredReview(machineReview([blocker(1, ['- **reraises:** F3 and F4'])])).status, 'invalid');
        assert.equal(parseStructuredReview(machineReview([blocker(1, ['- **reraises:** `F3`'])])).actionableFindings[0].reraises, 'F3');
    });
});

// Update only with a deliberate change to the review prompt; a declines-only change must leave it as is.
const PRE_DECLINES_PROMPT_SHA256 = '85f61d28d1373cebcb0f992882a2320d5513348670f99a21428f6dae3179ad32';
