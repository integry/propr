/**
 * Suggestion bodies are free-form prose: bold-label bullets must not
 * invalidate a review, a suggestion that does use merge-blocker fields is
 * shown verbatim instead of discarding the review, and every rejection
 * carries the section, record, and rule that failed.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const {
    analyzePublishableReview, parseStructuredReview, renderPublicReview,
} = await import('../src/jobs/reviewOutputParser.js');
const { buildReviewComment, describeInvalidReviewOutput } = await import('../src/jobs/reviewCommentFormatter.js');
const { closeConnection } = await import('@propr/core');

after(async () => {
    await closeConnection();
});

function review(suggestions: string[], findings: string[] = ['No actionable findings.']): string {
    return [
        '## Overall Evaluation',
        'The goal session store is close; a few edge cases remain.',
        '',
        '## Actionable Findings',
        ...findings,
        '',
        '## Suggestions and Follow-ups',
        ...suggestions,
        '',
        '## Score',
        'Score: 8/10',
    ].join('\n');
}

const LABEL_BULLET_SUGGESTIONS = [
    '### S1: Goal session store edge cases',
    '- **Shared GID:** the 0707 "open to node" mode lets any group member read goal dirs.',
    '- **API-side cleanup:** `removePiGoalSessions` runs in the API process, not the worker.',
    '',
    '### S2: Type the agent selector',
    '- **`AgentCliType`:** narrow the union so `pi` cannot be passed by mistake.',
    '- Plain bullet without a label.',
    '',
    '### S3: Plain prose',
    'Consider documenting the retention window.',
];

describe('suggestions with bold-label bullets', () => {
    test('parse as valid_clean and publish verbatim', () => {
        const body = review(LABEL_BULLET_SUGGESTIONS);
        const parsed = parseStructuredReview(body);
        assert.equal(parsed.status, 'valid_clean');
        assert.deepEqual(parsed.suggestions.map(suggestion => suggestion.id), ['S1', 'S2', 'S3']);
        assert.match(parsed.suggestions[0].description, /^- \*\*Shared GID:\*\* the 0707/);
        assert.match(parsed.suggestions[1].description, /^- \*\*`AgentCliType`:\*\* narrow/);

        const analysis = analyzePublishableReview(body);
        assert.equal(analysis.rejection, undefined);
        assert.deepEqual(analysis.degradedSuggestions, []);

        const rendered = renderPublicReview(body, undefined, { firstSuggestionNumber: 5 });
        assert.ok(rendered);
        assert.ok(rendered.includes('### S5: 🟢 Goal session store edge cases\n\n- **Shared GID:** the 0707'));
        assert.ok(rendered.includes('- **`AgentCliType`:** narrow the union'));
        const republished = parseStructuredReview(rendered);
        assert.equal(republished.status, 'valid_clean');
        assert.deepEqual(republished.suggestions.map(suggestion => suggestion.id), ['S5', 'S6', 'S7']);
        assert.equal(republished.score, 8);
    });

    test('publish beside a merge blocker', () => {
        const body = review(LABEL_BULLET_SUGGESTIONS, [
            '### F1: Goal dirs are group-readable',
            '- **category:** security',
            '- **violatedRequirement:** Goal directories are private to their session.',
            '- **evidence:** src/goalStore.ts:12 — mode 0707 grants the shared GID access.',
            '- **introducedByPR:** true — the PR sets the mode.',
            '- **requiredForMerge:** true',
            '- **minimumCorrection:** Use mode 0700.',
        ]);
        const comment = buildReviewComment(
            { agentAlias: 'claude', model: 'claude-fable', label: 'Fable' },
            { response: body, modelUsed: 'claude-fable', executionTimeMs: 1, success: true },
            undefined,
            { changedFilePaths: ['src/goalStore.ts'] },
        );
        const parsed = parseStructuredReview(comment);
        assert.equal(parsed.status, 'valid_with_blockers');
        assert.deepEqual(parsed.actionableFindings.map(finding => finding.id), ['F1']);
        assert.equal(parsed.suggestions.length, 3);
    });
});

describe('suggestions that use merge-blocker fields', () => {
    const body = review([
        '### S1: Harmless follow-up',
        '- **Note:** keep this one.',
        '',
        '### S2: Blocker-shaped suggestion',
        'Looks like a finding:',
        '- **evidence:** src/goalStore.ts:12 — mode 0707.',
        '- **Minimum fix:** use 0700.',
        '',
        '### S3: Uses a heading',
        'Intro.',
        '#### Details',
        'More text.',
    ]);

    test('publish the rest of the review and show the suggestion verbatim', () => {
        const analysis = analyzePublishableReview(body);
        assert.ok(analysis.publishable);
        assert.equal(analysis.rejection, undefined);
        assert.deepEqual(analysis.degradedSuggestions, ['S2', 'S3']);
        const { parsed } = analysis.publishable;
        assert.equal(parsed.status, 'valid_clean');
        assert.equal(parsed.score, 8);
        assert.equal(parsed.suggestions[0].description, '- **Note:** keep this one.');
        assert.match(parsed.suggestions[1].description, /shown verbatim:_\n\n {4}Looks like a finding:\n {4}- \*\*evidence:\*\* src\/goalStore\.ts:12/);
        assert.match(parsed.suggestions[2].description, /\n {4}#### Details\n/);

        const rendered = renderPublicReview(body);
        assert.ok(rendered);
        assert.ok(rendered.includes('The goal session store is close'));
        assert.ok(rendered.includes('No merge blockers.'));
        assert.ok(rendered.includes('Score: 8/10'));
        const republished = parseStructuredReview(rendered);
        assert.equal(republished.status, 'valid_clean');
        assert.deepEqual(republished.actionableFindings, []);
        assert.deepEqual(republished.suggestions.map(suggestion => suggestion.id), ['S1', 'S2', 'S3']);
    });

    test('stay strict when a published comment is parsed', () => {
        const published = [
            '## Overall Evaluation',
            'ok',
            '## Merge blockers',
            'No merge blockers.',
            '## Suggestions',
            'These are optional follow-ups and are not sent to `/fix`.',
            '',
            '### S4: 🟢 Blocker-shaped',
            '- **Evidence:** src/a.ts:1',
            '## Score',
            'Score: 7/10',
        ].join('\n');
        assert.equal(parseStructuredReview(published).status, 'invalid');
    });
});

describe('rejection reasons', () => {
    const cases: Array<{ name: string; body: string; section: string; record?: string; rule: RegExp }> = [
        {
            name: 'missing section',
            body: '## Overall Evaluation\nok\n## Score\nScore: 5/10',
            section: 'review', rule: /expected exactly the sections/,
        },
        {
            name: 'empty suggestion',
            body: review(['### S1: Empty', '', '### S2: Fine', 'Text.']),
            section: 'Suggestions and Follow-ups', record: 'S1', rule: /no description/,
        },
        {
            name: 'non-sequential suggestions',
            body: review(['### S1: One', 'Text.', '### S3: Three', 'Text.']),
            section: 'Suggestions and Follow-ups', rule: /numbered sequentially/,
        },
        {
            name: 'bad score',
            body: review(['No suggestions.']).replace('Score: 8/10', 'Score: 11/10'),
            section: 'Score', rule: /Score: N\/10/,
        },
        {
            name: 'finding missing a field',
            body: review(['No suggestions.'], [
                '### F1: Incomplete',
                '- **category:** correctness',
                '- **violatedRequirement:** x',
                '- **evidence:** src/a.ts:1',
                '- **introducedByPR:** true — yes',
                '- **requiredForMerge:** true',
            ]),
            section: 'Actionable Findings', record: 'F1', rule: /missing a required field/,
        },
    ];

    for (const { name, body, section, record, rule } of cases) {
        test(name, () => {
            const { publishable, rejection } = analyzePublishableReview(body);
            assert.equal(publishable, null);
            assert.ok(rejection);
            assert.equal(rejection.section, section);
            assert.equal(rejection.record, record);
            assert.match(rejection.rule, rule);
        });
    }

    test('uncited evidence names the finding', () => {
        const body = review(['No suggestions.'], [
            '### F1: Uncited',
            '- **category:** correctness',
            '- **violatedRequirement:** x',
            '- **evidence:** src/elsewhere.ts:1 — y',
            '- **introducedByPR:** true — yes',
            '- **requiredForMerge:** true',
            '- **minimumCorrection:** z',
        ]);
        const { rejection } = analyzePublishableReview(body, { changedFilePaths: ['src/a.ts'] });
        assert.deepEqual(rejection, {
            section: 'Actionable Findings', record: 'F1', rule: 'evidence does not cite a file this pull request changes',
        });
    });

    test('the invalid-review comment names the failing record and rule', () => {
        const body = review(['### S1: Empty', '', '### S2: Fine', 'Text.']);
        assert.equal(
            describeInvalidReviewOutput(body),
            'The review output could not be parsed, so it is not shown. Rejected at Suggestions and Follow-ups S1: suggestion has no description.',
        );
    });
});
