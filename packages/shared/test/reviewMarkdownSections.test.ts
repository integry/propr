import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAcceptanceCriteria, extractAcceptanceCriteria, extractLinkedIssuesAcceptanceCriteria, inspectAcceptanceCriteria, inspectAcceptanceReport, markdownBlocks } from '../src/acceptanceCriteria.js';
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

test('a long report is judged by its closing acceptance list, as when parsed whole', () => {
    const criteria = [{ id: 'AC1', text: 'Compare report totals.' }];
    const opening = '- AC1: met — Totals compared.';
    const closing = '- AC1: not met — Pending the final report.';
    const note = 'Handover has moved to the next business day. The team will confirm the schedule in the weekly meeting.';
    const closed = [{ ...criteria[0], status: 'not_met', evidence: 'Pending the final report.' }];
    const normal = [opening, ...Array.from({ length: 10 }, () => note), closing].join('\n\n');
    assert.deepEqual(evaluateAcceptanceCriteria(criteria, normal), closed);
    const longReport = [opening, ...Array.from({ length: 160 }, () => note), closing].join('\n\n');
    const manyLines = [opening, ...Array.from({ length: 220 }, (_, index) => `Note ${index + 1}.`), closing].join('\n\n');
    const longLine = [opening, Array.from({ length: 45 }, () => note).join(' '), closing].join('\n\n');
    const formatted = ['## Summary', '', '- Updated `src/report.ts`', '', '```ts', 'const AC1 = "met";', '```', '',
        ...Array.from({ length: 450 }, (_, index) => `- Step ${index + 1}: see [notes](https://example.com/${index}).`),
        '', '## Acceptance criteria', '', closing].join('\n');
    for (const report of [longReport, manyLines, longLine, formatted]) {
        assert.deepEqual(inspectAcceptanceReport(criteria, report), { results: closed, incomplete: false });
    }
});

test('a long report whose closing tail cannot settle every criterion stays unavailable', () => {
    const criteria = [{ id: 'AC1', text: 'Compare totals.' }, { id: 'AC2', text: 'Send the report.' }];
    const notes = Array.from({ length: 450 }, (_, index) => `Note ${index + 1}.`);
    // AC1 is stated only in the omitted opening.
    const early = ['- AC1: met — Totals compared.', '', ...notes, '', '- AC2: met — Sent.'].join('\n');
    assert.equal(inspectAcceptanceReport(criteria, early).incomplete, true);
    // A fence opened before the budget hides the closing lines; no safe start exists inside it.
    const fenced = ['```text', ...notes, '- AC1: met — example', '- AC2: met — example'].join('\n');
    assert.deepEqual(inspectAcceptanceReport(criteria, fenced),
        { results: criteria.map(criterion => ({ ...criterion, status: 'not_addressed' })), incomplete: true });
    const comment = ['<!--', '', ...notes.map(note => `${note}\n`), '- AC1: met — hidden', '- AC2: met — hidden', '-->'].join('\n');
    assert.equal(inspectAcceptanceReport(criteria, comment).incomplete, true);
});

test('an acceptance section far below formatted Markdown is found as when parsed whole', () => {
    const paragraphs = Array.from({ length: 220 }, (_, index) => `Background note ${index + 1}: the totals are reconciled weekly by the finance team before handover.`);
    const tail = ['## Acceptance criteria', '', '- Works.', '', '## Out of scope', '', '- X', ''].join('\n');
    const prefixes = [
        ['## Goal', '', 'Use `foo()` here.'],
        ['## Goal', '', '- Keep the [report](https://example.com) **as is**.', '  continued', '', '> Quoted', '', '| a | b |', '| - | - |', '| 1 | 2 |'],
        ['<div>', 'Intro', '</div>', '', '    indented code', '', '```md', '## Acceptance criteria', '- Example only.', '```'],
        ['<!--', '', '## Acceptance criteria', '', '- Commented out.', '', '-->'],
    ];
    for (const prefix of prefixes) {
        const body = [...prefix, '', ...paragraphs.flatMap(text => [text, '']), tail].join('\n');
        assert.ok(body.length > 16_384 && body.split('\n').length > 400);
        assert.deepEqual(inspectAcceptanceCriteria(body), { criteria: [{ id: 'AC1', text: 'Works.' }], incomplete: false });
    }
    // Prose that merely starts with the word, and a list-nested heading, far apart.
    const nested = ['Acceptance testing happens in staging.', '', ...paragraphs.flatMap(text => [`- ${text}`, '']),
        'Details:', '', '- Checklist', '', '  ## Acceptance criteria', '', '  - Nested works.', ''].join('\n');
    assert.deepEqual(inspectAcceptanceCriteria(nested), { criteria: [{ id: 'AC1', text: 'Nested works.' }], incomplete: false });
    // Without any heading the result is a complete, empty checklist, as before.
    assert.deepEqual(inspectAcceptanceCriteria(['Use `foo()`.', '', ...paragraphs].join('\n\n')), { criteria: [], incomplete: false });
});

test('65,536-character bodies from the quadratic reproductions stay fast', () => {
    const size = 65_536;
    const fill = (unit: string, prefix = '') => prefix + unit.repeat(Math.ceil((size - prefix.length) / unit.length)).slice(0, size - prefix.length);
    const criteria = [{ id: 'AC1', text: 'Works.' }];
    const bodies = [fill('*a'), fill('_@a'), fill('*a', '## Acceptance criteria\n\n- Works.\n\n'), fill('_@a', '## Acceptance criteria\n\n- Works.\n\n'),
        fill(`${'*a'.repeat(2_000)}\n`), fill(`${'_@a'.repeat(1_300)}\n`, '## Acceptance criteria\n\n- Works.\n\n## Notes\n\n')];
    for (const body of bodies) {
        assert.equal(body.length, size);
        let started = performance.now();
        extractAcceptanceCriteria(body);
        const extract = performance.now() - started;
        started = performance.now();
        evaluateAcceptanceCriteria(criteria, body);
        const evaluate = performance.now() - started;
        // A few hundred milliseconds at most here; generous headroom for busy CI machines.
        assert.ok(extract < 5_000 && evaluate < 5_000, `${body.slice(0, 20)}: ${extract} ms, ${evaluate} ms`);
    }
    for (const space of [' ', '\t']) {
        const heading = fill(space, '# a').slice(0, size - 1) + 'b';
        const body = `## Goal\n\nShip it.\n\n${heading}`.slice(0, size);
        const started = performance.now();
        extractIssueScopeExclusions(body);
        assert.ok(performance.now() - started < 1_000);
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
