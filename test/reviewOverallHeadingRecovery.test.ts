/**
 * A reviewer response that leaves out the `## Overall Evaluation` heading but
 * opens with evaluation prose (as a partial epic review did on PR #4098, which
 * started with `Partial epic review: N of M issues merged`) is recovered
 * instead of being discarded as invalid.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';

const {
    analyzePublishableReview, parseStructuredReview, renderPublicReview, restoreMissingOverallHeading,
} = await import('../src/jobs/reviewOutputParser.js');

const rest = [
    '## Actionable Findings',
    '### F1: Docker runners ignore their settings',
    '- **category:** correctness',
    '- **violatedRequirement:** Each runner uses its own daemon.',
    '- **evidence:** `src/runtime.ts` builds the runtime from process.env.',
    '- **introducedByPR:** true — the PR added named runners.',
    '- **requiredForMerge:** true',
    '- **minimumCorrection:** Pass the runner environment to the runtime.',
    '',
    '## Suggestions and Follow-ups',
    'No suggestions.',
    '',
    '## Score',
    'Score: 5/10',
].join('\n');

const headless = `Partial epic review: 16 of 17 issues merged\n\nThe integration is careful in most places.\n\n${rest}`;

describe('restoreMissingOverallHeading', () => {
    test('restores the heading above leading evaluation prose', () => {
        const restored = restoreMissingOverallHeading(headless);
        assert.ok(restored.startsWith('## Overall Evaluation\n\nPartial epic review: 16 of 17 issues merged\n'));
    });

    test('leaves a response that already has the heading unchanged', () => {
        const full = `## Overall Evaluation\n\nFine.\n\n${rest}`;
        assert.equal(restoreMissingOverallHeading(full), full);
    });

    test('does not invent an evaluation when nothing precedes the findings', () => {
        assert.equal(restoreMissingOverallHeading(rest), rest);
    });

    test('does not restore when another heading comes first', () => {
        const other = `## Summary\n\nText.\n\n${rest}`;
        assert.equal(restoreMissingOverallHeading(other), other);
    });

    test('does not restore when the preamble has a level-one heading', () => {
        const titled = `# Review\n\nText.\n\n${rest}`;
        assert.equal(restoreMissingOverallHeading(titled), titled);
    });
});

describe('publishing a review without the Overall Evaluation heading', () => {
    test('is publishable and keeps the partial epic line first in the evaluation', () => {
        const analysis = analyzePublishableReview(headless, { changedFilePaths: ['src/runtime.ts'] });
        assert.ok(analysis.publishable, JSON.stringify(analysis.rejection));
        assert.equal(analysis.publishable.parsed.status, 'valid_with_blockers');
        const rendered = renderPublicReview(headless, undefined, { changedFilePaths: ['src/runtime.ts'] });
        assert.ok(rendered?.startsWith('## Overall Evaluation\n\nPartial epic review: 16 of 17 issues merged'));
        assert.ok(rendered?.includes('## Merge blockers'));
    });

    test('parseStructuredReview reads the recovered response', () => {
        const parsed = parseStructuredReview(headless);
        assert.equal(parsed.status, 'valid_with_blockers');
        assert.equal(parsed.score, 5);
    });
});
