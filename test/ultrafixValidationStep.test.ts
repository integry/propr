/**
 * When an Ultrafix loop validates before a fix (issue #4050), and which of the
 * selected findings the validation receives.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasExecutedProvenance } from '@propr/shared';
import {
    countValidationCandidates, selectUltrafixValidationComments, shouldValidateBeforeFix, ultrafixValidationMode,
} from '../src/jobs/ultrafixValidationStep.js';

const finding = (id: string, evidence: string) => ({
    id, title: id, category: 'correctness' as const, violatedRequirement: 'r', evidence,
    introducedByPR: true as const, introducedByPRExplanation: 'e', requiredForMerge: true as const, minimumCorrection: 'm',
});
const comment = (id: number, findings: ReturnType<typeof finding>[]) => ({
    id, body: '', author: 'bot', created_at: '', suggestions: [], score: 5, reviewStatus: 'valid_with_blockers' as const,
    isPartial: false, actionableFindings: findings,
});

test('executed provenance is read from the evidence text', () => {
    assert.equal(hasExecutedProvenance('src/a.ts:1\n1. run\nexecuted: `npm test` fails'), true);
    assert.equal(hasExecutedProvenance('**Executed:** node repro.js'), true);
    assert.equal(hasExecutedProvenance('static trace: the guard is skipped'), false);
    assert.equal(hasExecutedProvenance('proposed regression: call twice'), false);
    assert.equal(hasExecutedProvenance('unexecuted: nothing ran'), false);
    assert.equal(hasExecutedProvenance(undefined), false);
});

test('off never validates; a loop state without a mode is off', () => {
    assert.equal(ultrafixValidationMode({}), 'off');
    assert.equal(shouldValidateBeforeFix({ stalledReviews: 9 }, { all: 3, unexecuted: 3 }), false);
    assert.equal(shouldValidateBeforeFix({ validationMode: 'off', stalledReviews: 9 }, { all: 3, unexecuted: 3 }), false);
});

test('static validates every cycle while a selected finding lacks executed evidence', () => {
    assert.equal(shouldValidateBeforeFix({ validationMode: 'static', stalledReviews: 0 }, { all: 2, unexecuted: 1 }), true);
    assert.equal(shouldValidateBeforeFix({ validationMode: 'static', stalledReviews: 5 }, { all: 2, unexecuted: 0 }), false);
});

test('on_stall validates only from a stall count of 2', () => {
    assert.equal(shouldValidateBeforeFix({ validationMode: 'on_stall' }, { all: 2, unexecuted: 0 }), false);
    assert.equal(shouldValidateBeforeFix({ validationMode: 'on_stall', stalledReviews: 1 }, { all: 2, unexecuted: 2 }), false);
    assert.equal(shouldValidateBeforeFix({ validationMode: 'on_stall', stalledReviews: 2 }, { all: 2, unexecuted: 0 }), true);
    assert.equal(shouldValidateBeforeFix({ validationMode: 'on_stall', stalledReviews: 3 }, { all: 2, unexecuted: 0 }), true);
});

test('static receives exactly the findings without executed evidence; must-implement findings are never validated', () => {
    const comments = [
        comment(1, [finding('F1', 'executed: npm test fails'), finding('F2', 'static trace: x')]),
        comment(2, [finding('F3', 'proposed regression: y'), finding('F4', 'static trace: z')]),
    ];
    const mustImplement = [{ sourceCommentId: 2, id: 'f4' }];
    const selected = selectUltrafixValidationComments(comments, 'static', mustImplement);
    assert.deepEqual(selected.map(c => [c.id, c.actionableFindings.map(f => f.id)]), [[1, ['F2']], [2, ['F3']]]);
    assert.deepEqual(countValidationCandidates(comments, mustImplement), { all: 3, unexecuted: 2 });

    const all = selectUltrafixValidationComments(comments, 'on_stall', mustImplement);
    assert.deepEqual(all.map(c => [c.id, c.actionableFindings.map(f => f.id)]), [[1, ['F1', 'F2']], [2, ['F3']]]);
    assert.deepEqual(selectUltrafixValidationComments([comment(3, [finding('F5', 'executed: ran')])], 'static'), []);
});
