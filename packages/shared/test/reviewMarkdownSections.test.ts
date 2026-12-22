import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAcceptanceCriteria, extractAcceptanceCriteria, extractLinkedIssuesAcceptanceCriteria, inspectAcceptanceCriteria, markdownBlocks } from '../src/acceptanceCriteria.js';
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

test('finds the acceptance and scope sections late in a full-length project issue', () => {
    const paragraph = (number: number) => `Migration note ${number}: Move the quarterly report into the shared workspace. The team will confirm the totals before archiving the original report. Review notes and meeting dates will stay with the original project until handover is complete.`;
    const background = Array.from({ length: 225 }, (_, index) => paragraph(index + 1)).join('\n\n');
    const beforeAppendix = ['# Finance migration', background, '## Acceptance criteria', '- Compare report totals.', '## Out of scope',
        '- Reorganizing archives.', '## Appendix'].join('\n\n') + '\n\n';
    const appendix = Array.from({ length: 50 }, (_, index) => paragraph(index + 226)).join('\n\n');
    const body = beforeAppendix + appendix.slice(0, 65_536 - beforeAppendix.length);
    assert.equal(body.length, 65_536);
    assert.deepEqual(extractAcceptanceCriteria(body), [{ id: 'AC1', text: 'Compare report totals.' }]);
    assert.deepEqual(extractIssueScopeExclusions(body), [{ heading: 'Out of scope', text: '- Reorganizing archives.' }]);
});

test('acceptance pre-scan skips fenced examples and preserves ambiguous Markdown context', () => {
    const common = ['# Migration', '', 'Review the totals before handover.', ''].join('\n');
    const bodies = [
        [common, '```md', '## Acceptance criteria', '- Example only.', '```', '## Acceptance criteria', '- Compare totals.'],
        [common, '> ## Acceptance criteria', '> - Quoted note only.', '', '- List notes', '  ## Acceptance criteria', '  - Compare totals.'],
        [common, '<!--', '## Acceptance criteria', '- Commented note only.', '-->', 'Acceptance criteria', '---', '- Compare totals.'],
        [common, 'Acceptance', 'criteria', '===', '- Compare totals.'],
    ];
    for (const lines of bodies) {
        assert.deepEqual(extractAcceptanceCriteria(lines.join('\n')), [{ id: 'AC1', text: 'Compare totals.' }]);
    }
});

test('a report outside the parsing budget never passes a criterion based on its opening statement', () => {
    const criteria = [{ id: 'AC1', text: 'Compare report totals.' }];
    const opening = '- AC1: met — Totals compared.';
    const closing = '- AC1: not met — Pending the final report.';
    const note = 'Handover has moved to the next business day. The team will confirm the schedule in the weekly meeting.';
    const normal = [opening, ...Array.from({ length: 10 }, () => note), closing].join('\n\n');
    assert.deepEqual(evaluateAcceptanceCriteria(criteria, normal),
        [{ ...criteria[0], status: 'not_met', evidence: 'Pending the final report.' }]);
    const longReport = [opening, ...Array.from({ length: 160 }, () => note), closing].join('\n\n');
    const manyLines = [opening, ...Array.from({ length: 220 }, (_, index) => `Note ${index + 1}.`), closing].join('\n\n');
    const longLine = [opening, Array.from({ length: 45 }, () => note).join(' '), closing].join('\n\n');
    for (const unfinished of [longReport, manyLines, longLine]) {
        assert.deepEqual(evaluateAcceptanceCriteria(criteria, unfinished), [{ ...criteria[0], status: 'not_addressed' }]);
    }
});

test('a cutoff inside an acceptance section cannot expose a partial checklist', () => {
    const notes = Array.from({ length: 220 }, (_, index) => `Handover note ${index + 1}.`);
    const body = ['## Acceptance criteria', '- Compare report totals.', ...notes, '- Confirm delivery.'].join('\n\n');
    assert.deepEqual(inspectAcceptanceCriteria(body), { criteria: [], incomplete: true });
    assert.deepEqual(extractLinkedIssuesAcceptanceCriteria([{ number: 2, body }]),
        { criteria: [], omittedIssueNumbers: [], unparsedIssueNumbers: [2] });
    assert.deepEqual(extractLinkedIssuesAcceptanceCriteria([{ number: 2, body }, { number: 7, body: '## Acceptance criteria\n- Send the report.' }]),
        { criteria: [{ id: '#7-AC1', text: 'Send the report.' }], omittedIssueNumbers: [], unparsedIssueNumbers: [2] });
    assert.deepEqual(inspectAcceptanceCriteria('Goal: send the report.'), { criteria: [], incomplete: false });
});


test('bare carriage returns keep Markdown containers, reporting and source offsets equivalent', () => {
    const lines = [
        '# Status', '', '> ## Acceptance criteria', '> - Earlier example only.', '',
        '## Acceptance criteria', '- Confirm the final report.', '  - Compare the shared copy.', '',
        '## Rollout', 'Archive the original.',
    ];
    const criteria = [{ id: 'AC1', text: 'Confirm the final report. Compare the shared copy.' }];
    for (const ending of ['\r', '\r\n', '\n']) {
        const body = lines.join(ending);
        assert.deepEqual(extractAcceptanceCriteria(body), criteria);
        const block = markdownBlocks(body).find(block => block.acceptanceHeading);
        assert.ok(block);
        assert.equal(body.slice(block.start, block.end), '## Acceptance criteria');
        const report = ['# Progress', '', '> - AC1: not met — Old note', '', '- AC1: met — Confirmed with finance'].join(ending);
        assert.deepEqual(evaluateAcceptanceCriteria(criteria, report), [{ ...criteria[0], status: 'met', evidence: 'Confirmed with finance' }]);
    }
});
