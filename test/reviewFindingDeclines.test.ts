/**
 * A `/fix` agent may decline a selected review finding with a reason. These
 * tests cover the host side: validation of `PROPR_DECLINED:` reports against
 * the selection, the completion comment, Redis tracking and re-selection.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeConnection } from '@propr/core';
import { extractDeclinedFindings } from '@propr/shared';

const { gatherUnprocessedReviewComments, markReviewFindingsProcessed, CLEAR_REVIEW_FINDING_RECORDS_SCRIPT } = await import('../src/jobs/reviewCommentGatherer.js');
const { resolveReviewFeedback, parseFixSelection, selectedReviewFeedbackIds, formatReviewCommentsSection } = await import('../src/jobs/reviewFindingSelector.js');
const { declinesForLoop, resolveDeclinedFindings, resolveDeclineReports, withRequiredFindings } = await import('../src/jobs/reviewFindingDeclines.js');
const { buildCompletionComment } = await import('../src/jobs/prCompletionComment.js');
const { renderPublicReview } = await import('../src/jobs/reviewOutputParser.js');

after(async () => {
    await closeConnection();
});

function finding(number: number): string[] {
    return [
        `### F${number}: Preserve invariant ${number}`,
        `- **violatedRequirement:** Invariant ${number} holds`,
        `- **evidence:** src/worker.ts:${100 + number} — the change breaks it`,
        '- **introducedByPR:** true — the PR added the change',
        '- **requiredForMerge:** true',
        `- **minimumCorrection:** restore invariant ${number}`,
        '',
    ];
}

const REVIEW = [
    '## Overall Evaluation', 'Three blockers.', '',
    '## Actionable Findings',
    ...finding(1), ...finding(2), ...finding(3),
    '## Suggestions and Follow-ups', '### S1: Optional', 'Optional follow-up.', '',
    '## Score', 'Score: 5/10',
].join('\n');

const REVIEW_COMMENT_ID = 501;

function reviewComments() {
    return [{
        id: REVIEW_COMMENT_ID,
        body: `${renderPublicReview(REVIEW, undefined, { firstFindingNumber: 1, firstSuggestionNumber: 1 })}\n<!-- propr:ai-review model="test" -->`,
        user: { login: 'propr-bot', type: 'Bot' },
        created_at: new Date().toISOString(),
    }];
}

function harness() {
    const sets = new Map<string, Set<string>>();
    const warnings: string[] = [];
    const redis = {
        async smembers(key: string) { return [...(sets.get(key) ?? [])]; },
        async expire() { return 1; },
        async eval(script: string, _keyCount: number, _lockKey: string, key: string, _token: string, ...args: string[]) {
            const values = sets.get(key) ?? new Set<string>();
            if (script === CLEAR_REVIEW_FINDING_RECORDS_SCRIPT) args.forEach(member => values.delete(member));
            else args.slice(1).forEach(member => values.add(member));
            sets.set(key, values);
            return 1;
        },
    };
    const logger = { debug() {}, info() {}, warn(_fields: unknown, message: string) { warnings.push(message); } };
    const options = {
        repoOwner: 'o', repoName: 'r', pullRequestNumber: 1,
        redisClient: redis as any, correlatedLogger: logger as any,
        prProcessingLockKey: 'lock:pr:o:r:1', prProcessingLockToken: 'token',
    };
    return { sets, warnings, logger, options };
}

const AGENT_MESSAGE = [
    'Fixed F1 and F2 and added regression tests.',
    '',
    'PROPR_DECLINED: F3 | not_reproduced | Ran the concurrent update test 200 times; the state never diverged because the write is already serialized by the queue.',
].join('\n');

async function completion(declinedFindings: any[] | undefined, selected: any, summary: string, commit = true, unresolvedDeclines?: any[]) {
    return buildCompletionComment(commit ? { commitHash: 'abcdef1234' } : null, [], {
        changesSummary: summary, commitMessage: 'Fix review feedback', llm: undefined, authorsText: '@octocat',
        addressedFeedback: selected, declinedFindings, unresolvedDeclines,
    }, { success: true, modifiedFiles: [], summary } as any);
}

describe('declined review findings', () => {
    test('one of three findings declined: outcome line, Declined Findings section and one marker', async () => {
        const { logger, options } = harness();
        const gathered = await gatherUnprocessedReviewComments(reviewComments(), options);
        const resolution = resolveReviewFeedback(gathered, parseFixSelection(''));
        const { reports, prose } = extractDeclinedFindings(AGENT_MESSAGE);
        const declined = resolveDeclinedFindings(reports, resolution.comments, logger as any);
        assert.deepEqual(declined.map(decline => [decline.findingId, decline.commentId, decline.reason]), [['F3', REVIEW_COMMENT_ID, 'not_reproduced']]);

        const body = await completion(declined, selectedReviewFeedbackIds(resolution.comments), prose);
        assert.match(body, /^> Addressed findings F1, F2 · declined F3$/m);
        assert.match(body, /## Declined Findings\n\n- \*\*F3\*\* \(`not_reproduced`\): Ran the concurrent update test 200 times/);
        assert.equal(body.match(/<!-- propr:declined-finding /g)?.length, 1);
        assert.match(body, new RegExp(`<!-- propr:declined-finding finding-id=F3 review-comment-id=${REVIEW_COMMENT_ID} reason=not_reproduced -->`));
        assert.ok(!body.includes('PROPR_DECLINED'), 'decline lines never reach the published prose');
    });

    test('decline lines are stripped even when the summary comes straight from the raw message', async () => {
        const body = await completion([], { findingIds: ['F1'], suggestionIds: [] }, AGENT_MESSAGE);
        assert.ok(!body.includes('PROPR_DECLINED'));
        assert.match(body, /Fixed F1 and F2/);
    });

    test('an unknown id or reason is ignored with a warning and never appears in the comment', async () => {
        const { warnings, logger, options } = harness();
        const gathered = await gatherUnprocessedReviewComments(reviewComments(), options);
        const resolution = resolveReviewFeedback(gathered, parseFixSelection('F1 F2'));
        const { reports } = extractDeclinedFindings([
            'Done.',
            'PROPR_DECLINED: F3 | immaterial | F3 was not selected in this run.',
            'PROPR_DECLINED: F2 | too_hard | This would take a while.',
        ].join('\n'));
        const declined = resolveDeclinedFindings(reports, resolution.comments, logger as any);
        assert.deepEqual(declined, []);
        assert.equal(warnings.length, 2);
        assert.match(warnings[0], /not a selected finding/);
        assert.match(warnings[1], /unknown reason/);

        const body = await completion(declined, selectedReviewFeedbackIds(resolution.comments), 'Done.');
        assert.match(body, /^> Addressed findings F1, F2$/m);
        assert.ok(!body.includes('Declined'));
        assert.ok(!body.includes('propr:declined-finding'));
    });

    test('fix prompt directs missing access, data and evidence to unresolved findings instead of declines', async () => {
        const { options } = harness();
        const gathered = await gatherUnprocessedReviewComments(reviewComments(), options);
        const resolution = resolveReviewFeedback(gathered, parseFixSelection(''));
        const prompt = formatReviewCommentsSection(resolution.comments, resolution.selected);
        assert.match(prompt, /Missing access, required data or evidence is not a reason to decline under any of the four reasons/);
        assert.match(prompt, /An unrun or skipped check is not evidence that a failure was not reproduced/);
        assert.match(prompt, /inability to verify a requirement does not make it immaterial/);
        assert.match(prompt, /name its F# id, the missing prerequisite and the remaining work, and report it as unresolved rather than addressed or declined/);
        assert.match(prompt, /Do not emit a decline marker for it/);
        assert.match(prompt, /If the run is configured to report blockers, follow the blocker-reporting instructions/);
    });

    test('a run without decline lines produces exactly the comment it produced before', async () => {
        const selected = { findingIds: ['F1', 'F2'], suggestionIds: [] };
        for (const commit of [true, false]) {
            assert.equal(await completion([], selected, 'Done.', commit), await completion(undefined, selected, 'Done.', commit));
        }
    });

    test('every finding declined with nothing committed keeps the Analyzed headline', async () => {
        const declined = [{ findingId: 'F1', commentId: REVIEW_COMMENT_ID, reason: 'already_fixed', explanation: 'Commit 1234567 already rejects it.' }];
        const body = await completion(declined, { findingIds: ['F1'], suggestionIds: [] }, 'Nothing to change.', false);
        assert.match(body, /^ℹ️ \*\*Analyzed the follow-up request\*\*/);
        assert.match(body, /^> Declined F1$/m);
        assert.match(body, /<!-- propr:declined-finding finding-id=F1 review-comment-id=501 reason=already_fixed -->/);
    });

    test('a declined finding is consumed for bare /fix and /fix all, and selected again by /fix <id>, which may not decline it', async () => {
        const { sets, warnings, logger, options } = harness();
        const first = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection(''));
        assert.match(formatReviewCommentsSection(first.comments, first.selected), /\*\*Declining a selected finding:\*\*[\s\S]*`contradicts_decision`/);
        const declined = resolveDeclinedFindings(extractDeclinedFindings(AGENT_MESSAGE).reports, first.comments, logger as any);
        await markReviewFindingsProcessed(first.comments, { ...options, declined });
        assert.deepEqual([...sets.get('processed-review-comments:o:r:1:declined')!], [`${REVIEW_COMMENT_ID}:F:F3`]);
        assert.deepEqual([...sets.get('processed-review-comments:o:r:1:findings')!].sort(), ['501:F:F1', '501:F:F2', '501:F:F3']);

        const regathered = await gatherUnprocessedReviewComments(reviewComments(), options);
        assert.deepEqual(resolveReviewFeedback(regathered, parseFixSelection('')).selected.findingIds, []);
        assert.deepEqual(resolveReviewFeedback(regathered, parseFixSelection('all')).selected.findingIds, []);
        // F1 was addressed, not declined: naming it does not select it again.
        assert.deepEqual(resolveReviewFeedback(regathered, parseFixSelection('F1')).unresolved.findingIds, ['F1']);

        const explicit = resolveReviewFeedback(regathered, parseFixSelection('F3'));
        assert.deepEqual(explicit.selected.findingIds, ['F3']);
        assert.deepEqual(explicit.comments[0].mustImplementFindingIds, ['F3']);
        assert.equal('declinedFindings' in explicit.comments[0], false);
        assert.match(formatReviewCommentsSection(explicit.comments, explicit.selected), /\*\*Must be implemented or reported as blocked:\*\* F3\./);

        const again = resolveDeclinedFindings(extractDeclinedFindings('PROPR_DECLINED: F3 | immaterial | Still minor.').reports, explicit.comments, logger as any);
        assert.deepEqual(again, []);
        assert.match(warnings.at(-1)!, /may not be declined/);
    });

    test('an Ultrafix fix after a review raised a declined finding again lists it as must-implement and ignores its decline line', async () => {
        const { warnings, logger, options } = harness();
        const bare = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection(''));
        const required = withRequiredFindings(bare.comments, [{ sourceCommentId: REVIEW_COMMENT_ID, id: 'f2' }, { sourceCommentId: 999, id: 'F1' }]);
        assert.deepEqual(required[0].mustImplementFindingIds, ['F2'], 'only the named finding of the named review comment');
        assert.match(formatReviewCommentsSection(required, bare.selected), /\*\*Must be implemented or reported as blocked:\*\* F2\./);
        const accepted = resolveDeclinedFindings(extractDeclinedFindings([
            'PROPR_DECLINED: F2 | immaterial | Still minor.', '', 'PROPR_DECLINED: F3 | immaterial | Rare trigger.',
        ].join('\n')).reports, required, logger as any);
        assert.deepEqual(accepted.map(decline => decline.findingId), ['F3']);
        assert.match(warnings.at(-1)!, /may not be declined/);
        // Without required findings the selection is unchanged.
        assert.deepEqual(withRequiredFindings(bare.comments, undefined), bare.comments);
        assert.equal('mustImplementFindingIds' in withRequiredFindings(bare.comments, [])[0], false);
    });

    test('a declined finding implemented by an explicit /fix <id> loses its decline and cannot be selected again', async () => {
        const { sets, logger, options } = harness();
        const first = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection(''));
        const declined = resolveDeclinedFindings(extractDeclinedFindings(AGENT_MESSAGE).reports, first.comments, logger as any);
        await markReviewFindingsProcessed(first.comments, { ...options, declined });

        const explicit = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection('F3'));
        assert.deepEqual(explicit.selected.findingIds, ['F3']);
        // The explicit run implements F3 without declining it.
        await markReviewFindingsProcessed(explicit.comments, options);
        assert.deepEqual([...sets.get('processed-review-comments:o:r:1:declined')!], []);
        assert.ok(sets.get('processed-review-comments:o:r:1:findings')!.has(`${REVIEW_COMMENT_ID}:F:F3`));

        const regathered = await gatherUnprocessedReviewComments(reviewComments(), options);
        assert.equal(regathered.some(comment => comment.declinedFindings?.length), false);
        const again = resolveReviewFeedback(regathered, parseFixSelection('F3'));
        assert.deepEqual(again.selected.findingIds, []);
        assert.deepEqual(again.unresolved.findingIds, ['F3']);
    });

    test('a run that declines one finding keeps that decline while clearing an earlier decline it addressed', async () => {
        const { sets, logger, options } = harness();
        const first = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection('F1'));
        await markReviewFindingsProcessed(first.comments, {
            ...options,
            declined: resolveDeclinedFindings(extractDeclinedFindings('PROPR_DECLINED: F1 | immaterial | Minor.').reports, first.comments, logger as any),
        });
        assert.deepEqual([...sets.get('processed-review-comments:o:r:1:declined')!], [`${REVIEW_COMMENT_ID}:F:F1`]);

        // `/fix F1 F2`: F1 is implemented, F2 is declined in this run.
        const second = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection('F1 F2'));
        assert.deepEqual([...second.selected.findingIds].sort(), ['F1', 'F2']);
        const declined = resolveDeclinedFindings(extractDeclinedFindings('PROPR_DECLINED: F2 | immaterial | Minor.').reports, second.comments, logger as any);
        assert.deepEqual(declined.map(decline => decline.findingId), ['F2']);
        await markReviewFindingsProcessed(second.comments, { ...options, declined });
        assert.deepEqual([...sets.get('processed-review-comments:o:r:1:declined')!], [`${REVIEW_COMMENT_ID}:F:F2`]);
    });
    test('a decline without an explanation is refused: not published as declined, not consumed, and selected again by bare /fix', async () => {
        const { sets, warnings, logger, options } = harness();
        const first = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection(''));
        const message = ['Fixed F1 and F2.', '', 'PROPR_DECLINED: F3 | not_reproduced |', '', 'PROPR_DECLINED: F2 | immaterial |   '].join('\n');
        const { reports, prose } = extractDeclinedFindings(message);
        assert.deepEqual(reports.map(report => [report.id, report.reason, report.explanation]), [['F3', 'not_reproduced', ''], ['F2', 'immaterial', '']]);

        const resolution = resolveDeclineReports(reports, first.comments, logger as any);
        assert.deepEqual(resolution.declined, []);
        assert.deepEqual(resolution.unresolved, [{ findingId: 'F3', commentId: REVIEW_COMMENT_ID }, { findingId: 'F2', commentId: REVIEW_COMMENT_ID }]);
        assert.equal(warnings.filter(warning => /no explanation was given; the finding stays unresolved/.test(warning)).length, 2);
        assert.deepEqual(resolveDeclinedFindings(reports, first.comments, logger as any), []);
        // The Ultrafix loop is told the refused declines too, so it keeps them open instead of addressed.
        assert.deepEqual(declinesForLoop(resolution.declined, resolution.unresolved),
            { unresolvedFindings: [{ findingId: 'F3', commentId: REVIEW_COMMENT_ID }, { findingId: 'F2', commentId: REVIEW_COMMENT_ID }] });
        assert.deepEqual(declinesForLoop([], []), {});

        const body = await completion(resolution.declined, selectedReviewFeedbackIds(first.comments), prose, true, resolution.unresolved);
        assert.match(body, /^> Addressed finding F1$/m);
        assert.ok(!body.includes('## Declined Findings'));
        assert.ok(!body.includes('propr:declined-finding'));
        assert.ok(!body.includes('No explanation was given'));
        assert.match(body, /## Unresolved Findings\n\n- \*\*F3\*\*: declined without an explanation[^\n]*remains open/);

        await markReviewFindingsProcessed(first.comments, { ...options, declined: resolution.declined, unresolved: resolution.unresolved });
        assert.equal(sets.get('processed-review-comments:o:r:1:findings')!.has('501:F:F1'), true);
        assert.equal(sets.get('processed-review-comments:o:r:1:findings')!.has('501:F:F3'), false);
        assert.equal(sets.get('processed-review-comments:o:r:1:findings')!.has('501:F:F2'), false);
        assert.equal(sets.get('processed-review-comments:o:r:1:declined'), undefined);

        const regathered = await gatherUnprocessedReviewComments(reviewComments(), options);
        assert.equal(regathered.some(comment => comment.declinedFindings?.length), false);
        assert.deepEqual(resolveReviewFeedback(regathered, parseFixSelection('')).selected.findingIds, ['F2', 'F3']);
    });

    test('an explained decline of the same finding still wins over an unexplained one', async () => {
        const { logger, options } = harness();
        const first = resolveReviewFeedback(await gatherUnprocessedReviewComments(reviewComments(), options), parseFixSelection(''));
        const { reports } = extractDeclinedFindings(['PROPR_DECLINED: F3 | immaterial |', '', 'PROPR_DECLINED: F3 | immaterial | Only reachable behind a debug flag.'].join('\n'));
        const resolution = resolveDeclineReports(reports, first.comments, logger as any);
        assert.deepEqual(resolution.declined.map(decline => [decline.findingId, decline.explanation]), [['F3', 'Only reachable behind a debug flag.']]);
        assert.deepEqual(resolution.unresolved, []);
    });
});
