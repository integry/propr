import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAcceptanceCriteria, extractAcceptanceCriteria } from '../src/acceptanceCriteria.js';
import { extractIssueScopeExclusions } from '../src/scopeExclusions.js';

test('ATX opener and optional closing hashes delimit only actual scope sections', () => {
    const body = [
        '# Out of scope#', 'Not an exclusion.', '   ##\t**Non-goals**:.\t###  ',
        'Ship later.', '### Related #code', '####### Not a heading', '##No space',
        '## Done', 'Outside the section.', '# Out of scope', 'Excluded too.', '#', 'Not excluded.',
    ].join('\r\n');
    assert.deepEqual(extractIssueScopeExclusions(body), [
        { heading: 'Non-goals:.', text: 'Ship later.\n### Related #code\n####### Not a heading\n##No space' },
        { heading: 'Out of scope', text: 'Excluded too.' },
    ]);
});

test('acceptance text and evidence keep inline spacing but normalize comment and continuation boundaries', () => {
    const body = ['## Acceptance criteria', '- Keep `column  name`  <!-- internal -->  intact',
        '  across lines:', '  - Use the same identifier.', '  - Document it.'].join('\r\n');
    const criteria = extractAcceptanceCriteria(body);
    assert.deepEqual(criteria, [{ id: 'AC1', text: 'Keep `column  name` intact across lines: Use the same identifier. Document it.' }]);
    const [result] = evaluateAcceptanceCriteria(criteria, '- AC1: met — Updated  <!-- note -->  `column  name`.');
    assert.equal(result.status, 'met');
    assert.equal(result.evidence, 'Updated `column  name`.');
});

test('mixed list and quote continuations stay quoted; a thematic break does not swallow the next criterion', () => {
    const criteria = extractAcceptanceCriteria(['## Acceptance criteria', '', '- Published result',
        '> - Local note', '>   with a continuation', '', '- - - - - - - - - -', '', '- Next result'].join('\n'));
    assert.deepEqual(criteria.map(({ text }) => text), ['Published result', 'Next result']);
});

test('a project brief with many ordinary paragraphs retains its closing sections', () => {
    const notes = Array.from({ length: 60 }, (_, row) => `Migration note ${row + 1}: archive the previous report after approval.`);
    const body = ['# Migration plan', ...notes, '## Constraints ##', '- Preserve the original.', '## Acceptance criteria:',
        '- Verify the final report.', '## Out of scope:', 'Renaming projects.'].join('\n\n');
    assert.deepEqual(extractAcceptanceCriteria(body), [{ id: 'AC1', text: 'Verify the final report.' }]);
    assert.deepEqual(extractIssueScopeExclusions(body), [{ heading: 'Out of scope:', text: 'Renaming projects.' }]);
});
