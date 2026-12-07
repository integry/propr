/**
 * `/validate` (issue #4049): the verdict marker, the selection of open merge
 * blockers, the run's prompt, the host-side validation of verdicts, and what a
 * verdict does afterwards: `not_reproduced` becomes a stored decline the next
 * `/fix` leaves out and the next review is shown, `confirmed` hands its
 * reproduction to the fix prompt, and anything else changes nothing.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeConnection } from '@propr/core';
import { extractValidatedFindings } from '@propr/shared';

const { gatherUnprocessedReviewComments, markReviewFindingsProcessed, CLEAR_REVIEW_FINDING_RECORDS_SCRIPT } = await import('../src/jobs/reviewCommentGatherer.js');
const { prepareFixReviewFeedback } = await import('../src/jobs/reviewFindingSelector.js');
const { renderPublicReview } = await import('../src/jobs/reviewOutputParser.js');
const { collectReviewDeclinedFindings, formatReviewDeclinedFindings } = await import('../src/jobs/reviewDeclinedFindings.js');
const { buildWorkEvidenceMarker, buildDeclinedFindingMarkers } = await import('../src/shared/workEvidenceMarker.js');
const {
    buildValidationPrompt, declinedComments, prepareValidationFindings, resolveValidationReports, validationCompletionHistory,
} = await import('../src/jobs/reviewFindingValidation.js');
const { formatAuthorizedFollowupRequests, scopeDecisionsWithNewerRequests, validationScopeRequests } = await import('../src/jobs/reviewFollowupRequests.js');
const {
    buildValidatedFindingMarkers, buildValidationCommentBody, collectConfirmedReproductions,
} = await import('../src/jobs/reviewFindingValidationComment.js');

after(async () => {
    await closeConnection();
});

const BOT = 'propr-dev[bot]';
const REVIEW_COMMENT_ID = 501;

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

const REVIEW_COMMENT = {
    id: REVIEW_COMMENT_ID,
    body: `${renderPublicReview(REVIEW, undefined, { firstFindingNumber: 1, firstSuggestionNumber: 1 })}\n<!-- propr:ai-review model="test" -->`,
    user: { login: BOT, type: 'Bot' },
    created_at: new Date(Date.now() - 60_000).toISOString(),
};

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
    };
    const lock = { prProcessingLockKey: 'lock:pr:o:r:1', prProcessingLockToken: 'token' };
    return { sets, warnings, logger, options, lock };
}

function validateMeta(commandLine: string, instructions = '') {
    return { mode: 'validate' as const, commandLine, instructions };
}

async function select(commandLine: string, h = harness(), comments: any[] = [REVIEW_COMMENT]) {
    return prepareValidationFindings({ commandMeta: validateMeta(commandLine), allComments: comments, ...h.options });
}

const AGENT_MESSAGE = [
    'Validated the three findings.',
    '',
    'PROPR_VALIDATED: F1 | confirmed | Ran `npm test -- worker.test.ts`; the new case fails with',
    '"invariant 1 violated" at src/worker.ts:101.',
    'PROPR_VALIDATED: F2 | not_reproduced | Ran the described concurrent update 200 times; the state never diverged.',
    'PROPR_VALIDATED: F3 | not_testable | The finding is about module boundaries, not runtime behaviour.',
].join('\n');

/** The "Finding validation" comment as the job posts it. */
function validationComment(id: number, verdicts: any[], declined: any[], createdAt = new Date().toISOString()) {
    const evidence = [buildWorkEvidenceMarker('completed', [900]), buildDeclinedFindingMarkers(declined), buildValidatedFindingMarkers(verdicts)].filter(Boolean).join('\n');
    return {
        id, user: { login: BOT, type: 'Bot' }, created_at: createdAt,
        body: buildValidationCommentBody({
            authorsText: '@octocat', headSha: 'abcdef1234567', findingIds: verdicts.map(verdict => verdict.findingId), verdicts, declined,
            taskUrl: 'https://propr.test/tasks/1', footer: { help: '', attribution: '<sub>ProPR</sub>', evidence: `_Processing comment ID: 900✓_\n${evidence}` },
        }),
    };
}

function fixJob(commandLine: string) {
    return { data: { commandMode: 'fix', commandMeta: { mode: 'fix', commandLine, bodyInstructions: '', instructions: commandLine } } } as any;
}

describe('the PROPR_VALIDATED marker', () => {
    test('verdict lines are extracted, with continuation lines, and removed from the prose', () => {
        const { reports, prose } = extractValidatedFindings(AGENT_MESSAGE);
        assert.deepEqual(reports.map(report => [report.id, report.verdict]), [['F1', 'confirmed'], ['F2', 'not_reproduced'], ['F3', 'not_testable']]);
        assert.match(reports[0].evidence, /fails with "invariant 1 violated" at src\/worker.ts:101\.$/);
        assert.equal(prose, 'Validated the three findings.');
    });

    test('a quoted or fenced example is not a verdict', () => {
        const message = ['> PROPR_VALIDATED: F1 | confirmed | quoted', '```', 'PROPR_VALIDATED: F2 | confirmed | fenced', '```'].join('\n');
        assert.deepEqual(extractValidatedFindings(message).reports, []);
    });
});

describe('/validate selection', () => {
    test('bare /validate selects every open merge blocker and never a suggestion', async () => {
        const selection = await select('');
        assert.deepEqual(selection.findingIds, ['F1', 'F2', 'F3']);
        assert.ok(selection.comments.every(comment => comment.suggestions.length === 0));
    });

    test('/validate F3 selects F3 only, with its full record in the prompt', async () => {
        const selection = await select('F3');
        assert.deepEqual(selection.findingIds, ['F3']);
        const prompt = buildValidationPrompt({ pullRequestNumber: 1, repoOwner: 'o', repoName: 'r', headSha: 'abc123', selection });
        assert.match(prompt, /### F3: Preserve invariant 3/);
        assert.match(prompt, /Invariant 3 holds/);
        assert.match(prompt, /src\/worker\.ts:103 — the change breaks it/);
        assert.match(prompt, /restore invariant 3/);
        assert.match(prompt, /PROPR_VALIDATED: <id> \| <confirmed \| not_reproduced \| not_testable \| out_of_scope>/);
        assert.match(prompt, /never commits or pushes/);
        assert.doesNotMatch(prompt, /### F1:/);
    });

    test('naming only suggestions, an unknown finding or a malformed identifier selects nothing', async () => {
        const suggestionsOnly = await select('S1');
        assert.deepEqual(suggestionsOnly.comments, []);
        assert.deepEqual(suggestionsOnly.ignoredSuggestionIds, ['S1']);
        const unknown = await select('F9');
        assert.deepEqual(unknown.comments, []);
        assert.deepEqual(unknown.unresolvedIds, ['F9']);
        assert.deepEqual((await select('F0')).malformedIds, ['F0']);
    });

    test('without open merge blockers nothing is selected', async () => {
        assert.deepEqual((await select('', harness(), [])).comments, []);
    });
});

describe('validation verdicts', () => {
    test('verdicts are accepted for selected findings; not_reproduced becomes a not_reproduced decline', async () => {
        const h = harness();
        const selection = await select('', h);
        const { verdicts, declined } = resolveValidationReports(extractValidatedFindings(AGENT_MESSAGE).reports, selection, h.logger as any);
        assert.deepEqual(verdicts.map(verdict => [verdict.findingId, verdict.commentId, verdict.verdict]),
            [['F1', REVIEW_COMMENT_ID, 'confirmed'], ['F2', REVIEW_COMMENT_ID, 'not_reproduced'], ['F3', REVIEW_COMMENT_ID, 'not_testable']]);
        assert.deepEqual(declined.map(decline => [decline.findingId, decline.commentId, decline.reason]), [['F2', REVIEW_COMMENT_ID, 'not_reproduced']]);
        assert.match(declined[0].explanation, /200 times/);
    });

    test('an unselected id, an unknown verdict, a missing evidence or a second verdict is ignored', async () => {
        const h = harness();
        const selection = await select('F1 F2', h);
        const { reports } = extractValidatedFindings([
            'PROPR_VALIDATED: F3 | confirmed | not selected',
            'PROPR_VALIDATED: F1 | maybe | unsure',
            'PROPR_VALIDATED: F2 | not_reproduced |',
            'PROPR_VALIDATED: F1 | confirmed | reproduced',
            'PROPR_VALIDATED: F1 | not_reproduced | second verdict',
        ].join('\n'));
        const { verdicts, declined } = resolveValidationReports(reports, selection, h.logger as any);
        assert.deepEqual(verdicts.map(verdict => [verdict.findingId, verdict.verdict]), [['F1', 'confirmed']]);
        assert.deepEqual(declined, []);
        assert.equal(h.warnings.length, 4);
    });

    test('the comment lists every finding with its verdict, a missing verdict included', () => {
        const verdicts = [{ findingId: 'F2', commentId: REVIEW_COMMENT_ID, verdict: 'not_reproduced' as const, evidence: 'Ran it; no divergence.' }];
        const declined = [{ findingId: 'F2', commentId: REVIEW_COMMENT_ID, reason: 'not_reproduced' as const, explanation: 'Ran it; no divergence.' }];
        const body = buildValidationCommentBody({
            authorsText: '@octocat', headSha: 'abcdef1234567', findingIds: ['F1', 'F2'], verdicts, declined,
            taskUrl: 'https://propr.test/tasks/1', footer: { help: '', attribution: '', evidence: buildValidatedFindingMarkers(verdicts) },
        });
        assert.match(body, /Finding validation/);
        assert.match(body, /- \*\*F1\*\*: no verdict\. The finding stays open and unchanged\./);
        assert.match(body, /- \*\*F2\*\* \(`not_reproduced`\): Ran it; no divergence\./);
        assert.match(body, /## Declined Findings\n\n- \*\*F2\*\* \(`not_reproduced`\): Ran it; no divergence\./);
        assert.match(body, /Nothing was committed or pushed/);
        assert.match(body, /<!-- propr:validated-finding finding-id=F2 review-comment-id=501 verdict=not_reproduced -->$/);
    });
});

describe('after validation', () => {
    async function validated(h: ReturnType<typeof harness>) {
        const selection = await select('', h);
        const { verdicts, declined } = resolveValidationReports(extractValidatedFindings(AGENT_MESSAGE).reports, selection, h.logger as any);
        await markReviewFindingsProcessed(declinedComments(selection.comments, declined), { ...h.options, ...h.lock, declined });
        return validationComment(950, verdicts, declined);
    }

    test('a not_reproduced finding is left out of /fix and shown to the next review as a not_reproduced decline', async () => {
        const h = harness();
        const comment = await validated(h);
        const comments = [REVIEW_COMMENT, comment];
        const fix = await prepareFixReviewFeedback({ job: fixJob(''), allComments: comments, ...h.options, proprLogin: BOT });
        assert.deepEqual(fix.resolution.selected.findingIds, ['F1', 'F3']);

        const declines = collectReviewDeclinedFindings(comments, BOT);
        assert.deepEqual(declines.map(decline => [decline.findingId, decline.reviewCommentId, decline.reason, decline.summaryCommentId]),
            [['F2', REVIEW_COMMENT_ID, 'not_reproduced', 950]]);
        const reviewSection = formatReviewDeclinedFindings(declines);
        assert.match(reviewSection, /\*\*F2: Preserve invariant 2\*\* — declined as `not_reproduced`/);
        assert.match(reviewSection, /200 times/);
    });

    test('the declined finding can be selected again by name and may then not be declined, as for any decline', async () => {
        const h = harness();
        const comment = await validated(h);
        const fix = await prepareFixReviewFeedback({ job: fixJob('F2'), allComments: [REVIEW_COMMENT, comment], ...h.options, proprLogin: BOT });
        assert.deepEqual(fix.resolution.selected.findingIds, ['F2']);
        assert.deepEqual(fix.selectedReviewComments[0].mustImplementFindingIds, ['F2']);
    });

    test('a confirmed finding is still selected by /fix and its prompt carries the reproduction', async () => {
        const h = harness();
        const comment = await validated(h);
        const fix = await prepareFixReviewFeedback({ job: fixJob('F1'), allComments: [REVIEW_COMMENT, comment], ...h.options, proprLogin: BOT });
        assert.deepEqual(fix.resolution.selected.findingIds, ['F1']);
        assert.match(fix.reviewCommentsSection, /Confirmed reproduction \(from finding validation\)/);
        assert.match(fix.reviewCommentsSection, /Ran `npm test -- worker\.test\.ts`; the new case fails with "invariant 1 violated"/);
    });

    test('a not_testable finding, or one without a verdict, reaches /fix exactly as before', async () => {
        const h = harness();
        const comment = await validated(h);
        const noVerdict = validationComment(951, [], []);
        for (const ids of ['F3', '']) {
            const plain = await prepareFixReviewFeedback({ job: fixJob(ids), allComments: [REVIEW_COMMENT], ...harness().options, proprLogin: BOT });
            const after = await prepareFixReviewFeedback({ job: fixJob(ids || 'F3'), allComments: [REVIEW_COMMENT, comment, noVerdict], ...h.options, proprLogin: BOT });
            if (ids) assert.equal(after.reviewCommentsSection, plain.reviewCommentsSection);
            assert.doesNotMatch(after.reviewCommentsSection, /### F3[\s\S]*Confirmed reproduction/);
        }
    });

    test('only ProPR\'s own validation comments supply reproductions, and a later verdict replaces an earlier one', () => {
        const confirmed = [{ findingId: 'F1', commentId: REVIEW_COMMENT_ID, verdict: 'confirmed' as const, evidence: 'Reproduced.' }];
        const notTestable = [{ findingId: 'F1', commentId: REVIEW_COMMENT_ID, verdict: 'not_testable' as const, evidence: 'Structural.' }];
        const first = validationComment(960, confirmed, [], '2026-12-01T00:00:00Z');
        assert.equal(collectConfirmedReproductions([first], BOT).get(`${REVIEW_COMMENT_ID}:F1`), 'Reproduced.');
        assert.equal(collectConfirmedReproductions([{ ...first, user: { login: 'mallory', type: 'User' } }], BOT).size, 0);
        const later = validationComment(961, notTestable, [], '2026-12-02T00:00:00Z');
        assert.equal(collectConfirmedReproductions([later, first], BOT).size, 0);
    });

    test('the decline is recorded in Redis like a /fix decline', async () => {
        const h = harness();
        await validated(h);
        const gathered = await gatherUnprocessedReviewComments([REVIEW_COMMENT], h.options);
        assert.deepEqual(gathered[0].actionableFindings.map(finding => finding.id), ['F1', 'F3']);
        assert.deepEqual(gathered[0].declinedFindings?.map(finding => finding.id), ['F2']);
    });
});

describe('out_of_scope verdict (issue #4109)', () => {
    const OUT_OF_SCOPE_MESSAGE = [
        'Validated the findings.',
        '',
        'PROPR_VALIDATED: F1 | Out_Of_Scope | Out of scope (issue #7): "races between concurrent processes". The failure needs two workers;',
        'it reproduces, but the issue excludes it.',
        'PROPR_VALIDATED: F3 | not_testable | Structural.',
    ].join('\n');

    test('the verdict line is parsed, with its continuation, and lower-cased', () => {
        const { reports } = extractValidatedFindings(OUT_OF_SCOPE_MESSAGE);
        assert.deepEqual(reports.map(report => [report.id, report.verdict]), [['F1', 'out_of_scope'], ['F3', 'not_testable']]);
        assert.match(reports[0].evidence, /^Out of scope \(issue #7\): "races between concurrent processes"\. .* it reproduces, but the issue excludes it\.$/);
    });

    test('an out_of_scope verdict becomes an out_of_scope decline that names the exclusion', async () => {
        const h = harness();
        const selection = await select('', h);
        const { verdicts, declined } = resolveValidationReports(extractValidatedFindings(OUT_OF_SCOPE_MESSAGE).reports, selection, h.logger as any);
        assert.deepEqual(verdicts.map(verdict => [verdict.findingId, verdict.verdict]), [['F1', 'out_of_scope'], ['F3', 'not_testable']]);
        assert.deepEqual(declined.map(decline => [decline.findingId, decline.commentId, decline.reason]), [['F1', REVIEW_COMMENT_ID, 'out_of_scope']]);
        assert.match(declined[0].explanation, /^Out of scope \(issue #7\)/);
    });

    test('without any exclusion given to the run, an out_of_scope line is ignored and the finding stays open', async () => {
        const h = harness();
        const selection = await select('', h);
        const { verdicts, declined } = resolveValidationReports(extractValidatedFindings(OUT_OF_SCOPE_MESSAGE).reports, selection, h.logger as any,
            { scopeExclusionsGiven: false });
        assert.deepEqual(verdicts.map(verdict => verdict.findingId), ['F3']);
        assert.deepEqual(declined, []);
        assert.match(h.warnings[0], /no scope exclusion was given to this run/);
    });

    test('a misspelled or missing verdict behaves as before: ignored, the finding stays open', async () => {
        const h = harness();
        const selection = await select('', h);
        const { reports } = extractValidatedFindings([
            'PROPR_VALIDATED: F1 | out-of-scope | Out of scope (issue #7)',
            'PROPR_VALIDATED: F2 | out_of_scope |',
            'PROPR_VALIDATED: F3',
        ].join('\n'));
        const { verdicts, declined } = resolveValidationReports(reports, selection, h.logger as any);
        assert.deepEqual(verdicts, []);
        assert.deepEqual(declined, []);
        assert.equal(h.warnings.length, 3);
    });

    test('the prompt offers the verdict with the exclusions, the exceptions and the newer /scope decisions', async () => {
        const selection = await select('');
        const prompt = buildValidationPrompt({
            pullRequestNumber: 1, repoOwner: 'o', repoName: 'r', headSha: 'abc123', selection,
            scopeExclusions: '---\n**Out of scope** (issue #7)\n- Races between concurrent processes.\n---\n',
            scopeDecisions: '---\n**Scope decision** (comment 9, 2026-12-01T00:00:00Z, requested by @owner)\nRaces in the uploader are in scope again.\n---\n',
        });
        assert.match(prompt, /- `out_of_scope`: the finding falls under one of the scope exclusions below/);
        assert.match(prompt, /A finding that is reproducible but out of scope is `out_of_scope`\./);
        assert.match(prompt, /An exclusion never covers: a failure of an acceptance criterion; a security or authorization defect; data loss or corruption on the normal, single-process path; a regression in behaviour that existed before this pull request\./);
        assert.ok(prompt.indexOf('Races between concurrent processes') < prompt.indexOf('Races in the uploader are in scope again'));
        assert.match(prompt, /where one conflicts with an exclusion above, the entry wins/);
        const without = buildValidationPrompt({ pullRequestNumber: 1, repoOwner: 'o', repoName: 'r', headSha: 'abc123', selection });
        assert.match(without, /No exclusion was recorded for this pull request, so no finding is `out_of_scope`\./);
    });

    async function demoted(h: ReturnType<typeof harness>) {
        const selection = await select('', h);
        const { verdicts, declined } = resolveValidationReports(extractValidatedFindings(OUT_OF_SCOPE_MESSAGE).reports, selection, h.logger as any);
        await markReviewFindingsProcessed(declinedComments(selection.comments, declined), { ...h.options, ...h.lock, declined });
        return validationComment(970, verdicts, declined);
    }

    test('the finding is left out of the next /fix, and /fix F1 still selects it explicitly', async () => {
        const h = harness();
        const comment = await demoted(h);
        const fix = await prepareFixReviewFeedback({ job: fixJob(''), allComments: [REVIEW_COMMENT, comment], ...h.options, proprLogin: BOT });
        assert.deepEqual(fix.resolution.selected.findingIds, ['F2', 'F3']);
        const explicit = await prepareFixReviewFeedback({ job: fixJob('F1'), allComments: [REVIEW_COMMENT, comment], ...h.options, proprLogin: BOT });
        assert.deepEqual(explicit.resolution.selected.findingIds, ['F1']);
    });

    test('the validation comment shows the verdict, and the next review is told the finding was demoted', async () => {
        const h = harness();
        const comment = await demoted(h);
        assert.match(comment.body, /- \*\*F1\*\* \(`out_of_scope`\): Out of scope \(issue #7\)/);
        assert.match(comment.body, /> `out_of_scope`: the finding falls under a scope exclusion/);
        assert.match(comment.body, /<!-- propr:validated-finding finding-id=F1 review-comment-id=501 verdict=out_of_scope -->/);
        const declines = collectReviewDeclinedFindings([REVIEW_COMMENT, comment], BOT);
        assert.deepEqual(declines.map(decline => [decline.findingId, decline.reason, decline.summaryCommentId]), [['F1', 'out_of_scope', 970]]);
        const section = formatReviewDeclinedFindings(declines);
        assert.match(section, /\*\*F1: Preserve invariant 1\*\* — demoted as `out_of_scope` by a finding validation/);
        assert.match(section, /Exclusion it falls under, per the validation: Out of scope \(issue #7\)/);

        const { buildReviewPrompt } = await import('../src/jobs/reviewPromptBuilder.js');
        const prompt = buildReviewPrompt({
            pullRequestNumber: 1, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'spec', repoOwner: 'o', repoName: 'r', declinedFindings: section,
        });
        assert.match(prompt, /it is never raised again as an F# blocker: you may mention it again only as an S# suggestion that names the exclusion/);
        const other = buildReviewPrompt({
            pullRequestNumber: 1, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'spec', repoOwner: 'o', repoName: 'r',
            declinedFindings: '- **F2** — declined as `immaterial` (review comment 501; fix summary comment 6)',
        });
        assert.doesNotMatch(other, /never raised again as an F# blocker/);
    });

    test('validation keeps a newer completed follow-up that restores work an older /scope decision excluded', () => {
        const requests = [
            { commentId: 5, createdAt: '2026-11-01T00:00:00Z', requester: 'owner', text: 'EARLY-FOLLOWUP predates every decision.' },
            { commentId: 9, createdAt: '2026-12-01T00:00:00Z', requester: 'owner', text: 'Exclude the uploader retries.', kind: 'scope' as const },
            { commentId: 12, createdAt: '2026-12-03T00:00:00Z', requester: 'owner', text: 'RESTORE: the uploader retries are in scope again.' },
        ];
        const scoped = scopeDecisionsWithNewerRequests(requests);
        assert.deepEqual(scoped.map(request => request.commentId), [12, 9]);
        assert.deepEqual(scopeDecisionsWithNewerRequests(requests.filter(request => !request.kind)), []);

        const prompt = buildValidationPrompt({
            pullRequestNumber: 1, repoOwner: 'o', repoName: 'r', headSha: 'abc123',
            selection: { comments: [], findingIds: [], ignoredSuggestionIds: [] } as never,
            scopeDecisions: formatAuthorizedFollowupRequests(scoped),
        });
        assert.ok(prompt.indexOf('RESTORE: the uploader retries are in scope again.') < prompt.indexOf('Exclude the uploader retries.'));
        assert.match(prompt, /\*\*Follow-up request\*\* \(comment 12,/);
        assert.match(prompt, /work that a newer follow-up request or scope decision puts back in scope is not excluded by an older decision or by an exclusion above/);
        assert.doesNotMatch(prompt, /EARLY-FOLLOWUP/);
    });

    test('with issue exclusions, validation keeps a completed follow-up restoring excluded work when no /scope decision exists', () => {
        const requests = [
            { commentId: 12, createdAt: '2026-12-03T00:00:00Z', requester: 'owner', text: 'RESTORE: the uploader retries are in scope again.' },
            { commentId: 4, createdAt: '2026-11-01T00:00:00Z', requester: 'owner', text: 'OLDER: tidy the logs.' },
        ];
        assert.deepEqual(validationScopeRequests(requests, { exclusionsGiven: true }).map(request => request.commentId), [12, 4]);
        // Without exclusions only a decision can exclude anything, so nothing is listed.
        assert.deepEqual(validationScopeRequests(requests, { exclusionsGiven: false }), []);

        const scopeExclusions = '### Out of scope (issue #7)\nUploader retries.';
        const prompt = buildValidationPrompt({
            pullRequestNumber: 1, repoOwner: 'o', repoName: 'r', headSha: 'abc123',
            selection: { comments: [], findingIds: [], ignoredSuggestionIds: [] } as never,
            scopeExclusions, scopeDecisions: formatAuthorizedFollowupRequests(validationScopeRequests(requests, { exclusionsGiven: true })),
        });
        assert.ok(prompt.indexOf('Uploader retries.') < prompt.indexOf('RESTORE: the uploader retries are in scope again.'));
        assert.match(prompt, /\*\*Follow-up request\*\* \(comment 12,/);
        assert.match(prompt, /a follow-up request that puts excluded work back in scope overrides the exclusion even when no scope decision exists/);
    });

    test('with issue exclusions, validation keeps a restoring follow-up older than an unrelated later /scope decision, newest first', () => {
        const requests = [
            { commentId: 5, createdAt: '2026-11-01T00:00:00Z', requester: 'owner', text: 'RESTORE: the uploader retries are in scope again.' },
            { commentId: 9, createdAt: '2026-12-01T00:00:00Z', requester: 'owner', text: 'UNRELATED: the CSV export stays out.', kind: 'scope' as const },
            { commentId: 12, createdAt: '2026-12-03T00:00:00Z', requester: 'owner', text: 'NEWEST: rename the flag.' },
        ];
        // The decision-only view drops the restoring request; the validation view keeps it, in newest-first order.
        assert.deepEqual(scopeDecisionsWithNewerRequests(requests).map(request => request.commentId), [12, 9]);
        assert.deepEqual(validationScopeRequests(requests, { exclusionsGiven: true }).map(request => request.commentId), [12, 9, 5]);
        assert.deepEqual(validationScopeRequests(requests, { exclusionsGiven: false }).map(request => request.commentId), [12, 9]);

        const prompt = buildValidationPrompt({
            pullRequestNumber: 1, repoOwner: 'o', repoName: 'r', headSha: 'abc123',
            selection: { comments: [], findingIds: [], ignoredSuggestionIds: [] } as never,
            scopeExclusions: '### Out of scope (issue #7)\nUploader retries.',
            scopeDecisions: formatAuthorizedFollowupRequests(validationScopeRequests(requests, { exclusionsGiven: true })),
        });
        const order = ['NEWEST: rename the flag.', 'UNRELATED: the CSV export stays out.', 'RESTORE: the uploader retries are in scope again.'].map(text => prompt.indexOf(text));
        assert.ok(order.every(index => index >= 0));
        assert.deepEqual([...order].sort((a, b) => a - b), order);
    });

    test('the stored result carries out_of_scope like the other verdicts, through the REST task history schema (AC8)', async () => {
        const history = validationCompletionHistory(['F1', 'F2', 'F3'], [
            { findingId: 'F1', commentId: 501, verdict: 'out_of_scope', evidence: 'Out of scope (issue #7)' },
            { findingId: 'F2', commentId: 501, verdict: 'confirmed', evidence: 'Ran it.' },
            { findingId: 'F3', commentId: 501, verdict: 'out_of_scope', evidence: 'Non-goals (issue #7)' },
        ] as never);
        assert.deepEqual(history.validation.verdicts.map(verdict => verdict.verdict), ['out_of_scope', 'confirmed', 'out_of_scope']);
        assert.equal(history.notificationRecap, 'Validated 3 findings: 2 out_of_scope, 1 confirmed');

        // REST (`GET /api/task/{taskId}/history`), its generated client type and MCP `get_task_events` return the stored metadata as is.
        const { TaskEvent } = await import('../packages/api/openapi/schemasTaskHistory.js');
        const event = { state: 'completed', timestamp: '2026-12-07T00:00:00Z', metadata: { commandMode: 'validate', validation: history.validation, notificationRecap: history.notificationRecap } };
        assert.deepEqual(TaskEvent.parse(event).metadata, event.metadata);
    });
});
