/**
 * Issue body summaries in the objective of an epic review (issue #4025): the
 * shared budget, the choice of what a shortened summary keeps and its cut.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const {
    allocateEpicIssueSummaryAllowances, cutAtBoundary, summarizeEpicIssueBody, summarizeEpicIssueBodies,
    EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, EPIC_ISSUE_SUMMARY_MAX_CHARS, EPIC_ISSUE_SUMMARY_MIN_CHARS, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER,
} = await import('../src/jobs/epicIssueSummary.js');

function issueBody(filler: number): string {
    return [
        '## Problem',
        '',
        'The plan objective cuts issue summaries mid-sentence. Reviewers cannot see the requirements.',
        '',
        '## Details',
        '',
        `${'The provider-selection rules explain when a provider gets no plugin. '.repeat(filler)}`.trim(),
        '',
        '- Netlify has no plugin because it is deployment only.',
        '- Figma has no plugin because it is design only.',
        '',
        '## Acceptance criteria',
        '',
        '- [ ] Every merged issue summary appears in full for a small epic.',
        '- [ ] Summaries stay within the total budget.',
        '- [ ] A shortened summary ends at a boundary.',
        '',
        '## Notes',
        '',
        'Constants are enough.',
    ].join('\n');
}

describe('allocateEpicIssueSummaryAllowances', () => {
    test('few issues get the ceiling, many get the floor, and the total holds', () => {
        assert.deepEqual(allocateEpicIssueSummaryAllowances([10_000, 10_000]), [EPIC_ISSUE_SUMMARY_MAX_CHARS, EPIC_ISSUE_SUMMARY_MAX_CHARS]);
        const fifty = allocateEpicIssueSummaryAllowances(new Array(50).fill(10_000));
        assert.ok(fifty.every(allowance => allowance === EPIC_ISSUE_SUMMARY_MIN_CHARS));
        assert.ok(fifty.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        const twenty = allocateEpicIssueSummaryAllowances(new Array(20).fill(10_000));
        assert.ok(twenty.every(allowance => allowance === EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 20));
    });

    test('short issues leave their unused share to long ones', () => {
        const lengths = [...new Array(10).fill(100), ...new Array(10).fill(10_000)];
        const allowances = allocateEpicIssueSummaryAllowances(lengths);
        assert.deepEqual(allowances.slice(0, 10), new Array(10).fill(100));
        assert.deepEqual(allowances.slice(10), new Array(10).fill(2_900));
    });

    test('past the plan size the floor allows, the total budget still holds', () => {
        const sixty = allocateEpicIssueSummaryAllowances(new Array(60).fill(10_000));
        assert.ok(sixty.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        assert.ok(sixty.every(allowance => allowance === EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 60));
        const many = allocateEpicIssueSummaryAllowances(new Array(1_001).fill(10_000));
        assert.ok(many.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
    });
});

describe('cutAtBoundary', () => {
    test('ends at a sentence end or a list item, never mid-sentence', () => {
        assert.equal(cutAtBoundary('First sentence. Second sentence goes on.', 30), 'First sentence.');
        assert.equal(cutAtBoundary('Intro:\n- item one\n- item two is long', 30), 'Intro:\n- item one');
        assert.equal(cutAtBoundary('no boundary at all here', 10), '');
        assert.equal(cutAtBoundary('fits', 10), 'fits');
    });

    test('a list item ends where all of its lines end', () => {
        const text = '- The provider must\n  get a plugin when it has an API\n- Next item';
        assert.equal(cutAtBoundary(text, 25), '');
        assert.equal(cutAtBoundary(text, 55), '- The provider must\n  get a plugin when it has an API');
        assert.equal(cutAtBoundary('- The provider must\nlazily continue here\n- Next', 30), '');
    });

    test('the period of an ordered-list marker is not a sentence end', () => {
        assert.equal(cutAtBoundary(`1. ${'word '.repeat(50)}`, 100), '');
        assert.equal(cutAtBoundary('  12. item text goes on and on', 20), '');
        assert.equal(cutAtBoundary('> 1. quoted item goes on and on', 20), '');
        assert.equal(cutAtBoundary('- 1. nested item goes on and on', 20), '');
        assert.equal(cutAtBoundary('Intro.\n1. First item ends.\n2. Second item goes on', 30), 'Intro.\n1. First item ends.');
        assert.equal(cutAtBoundary('Version 2. The rest goes on and on', 15), 'Version 2.');
    });
});

describe('summarizeEpicIssueBody', () => {
    test('a body shorter than its allowance is unchanged and unmarked', () => {
        const body = issueBody(2);
        const crlf = `\r\n${body.replace(/\n/g, '\r\n')}\r\n`;
        assert.equal(summarizeEpicIssueBody(crlf, crlf.length), crlf);
        assert.equal(summarizeEpicIssueBody(body, body.length), body);
        assert.deepEqual(summarizeEpicIssueBodies([crlf]), [crlf]);
    });

    test('a shortened summary keeps the opening and the acceptance criteria and ends with the marker', () => {
        const body = issueBody(60);
        const summary = summarizeEpicIssueBody(body, 1_200);
        assert.ok(summary.length <= 1_200, `${summary.length}`);
        assert.ok(summary.startsWith('## Problem\n\nThe plan objective cuts issue summaries mid-sentence. Reviewers cannot see the requirements.'));
        assert.ok(summary.includes('Acceptance criteria:\n- Every merged issue summary appears in full for a small epic.\n- Summaries stay within the total budget.\n- A shortened summary ends at a boundary.'));
        assert.ok(summary.endsWith(`\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        const kept = summary.slice(0, -EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length).trimEnd();
        assert.match(kept, /(?:[.!?]|\n- [^\n]+)$/, 'ends at a sentence or list-item boundary');
        // The rest of the body from the top fills the room between, cut at a sentence.
        assert.ok(summary.includes('## Details\n\nThe provider-selection rules explain when a provider gets no plugin.'));
        assert.ok(!summary.includes('## Acceptance criteria'), 'the raw criteria section is not repeated');
    });

    test('criteria that do not fit whole are kept up to a list item', () => {
        const body = `${'Opening sentence is here. '.repeat(15).trim()}\n\n## Acceptance criteria\n\n${Array.from({ length: 20 }, (_, i) => `- [ ] Criterion number ${i} must be satisfied by the change.`).join('\n')}`;
        const summary = summarizeEpicIssueBody(body, 700);
        assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= 700, `${summary.length}`);
        assert.match(summary, /\n- Criterion number \d+ must be satisfied by the change\.\n\n\[Summary shortened/);
        // At the floor the criteria end at the last whole item; the next one is not started.
        const atFloor = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(atFloor.length <= EPIC_ISSUE_SUMMARY_MIN_CHARS, `${atFloor.length}`);
        assert.ok(atFloor.endsWith(`\n- Criterion number 0 must be satisfied by the change.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), atFloor);
        assert.ok(!atFloor.includes('…') && !atFloor.includes('Criterion number 1'));
    });

    test('fitting criteria keep their room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\n- Preserve compatibility.`;
        const summary = summarizeEpicIssueBody(body, 700);
        assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= 700, `${summary.length}`);
        assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
        assert.ok(summary.endsWith(`Opening sentence.\n\nAcceptance criteria:\n- Preserve compatibility.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // At the floor the opening keeps whole sentences only; no partial sentence is added to fill it.
        const atFloor = summarizeEpicIssueBody(body, 600);
        assert.ok(atFloor.length <= 600 && atFloor.length > 600 - 'Opening sentence. '.length, `${atFloor.length}`);
        assert.ok(atFloor.endsWith(`Opening sentence.\n\nAcceptance criteria:\n- Preserve compatibility.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        assert.ok(!atFloor.includes('…'));
    });

    test('criteria beyond the extractor\'s reporting limits are kept when they fit', () => {
        const items = Array.from({ length: 21 }, (_, i) => `Criterion ${i + 1} holds.`);
        const longCriterion = `The long criterion ${'stays whole and readable '.repeat(16).trim()}.`;
        assert.ok(longCriterion.length > 300);
        const body = [
            'Short opening.', '', '## Details', '', 'Detail sentence. '.repeat(300).trim(), '',
            '## Acceptance criteria', '', ...items.map(item => `- [ ] ${item}`), `- [ ] ${longCriterion}`,
        ].join('\n');
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MAX_CHARS);
        assert.ok(summary.length <= EPIC_ISSUE_SUMMARY_MAX_CHARS, `${summary.length}`);
        assert.ok(summary.includes(`Acceptance criteria:\n${[...items, longCriterion].map(item => `- ${item}`).join('\n')}`));
    });

    test('an opening list item whose lines do not all fit is left out, not cut', () => {
        const body = `- The provider must\n  ${'get a plugin when it has a public API and users ask for it '.repeat(12).trim()}.\n\nThe rest follows. ${'More detail here. '.repeat(40)}`;
        const summary = summarizeEpicIssueBody(body, 600);
        assert.ok(summary.length <= 600);
        assert.ok(!summary.includes('The provider must'), summary);
        assert.ok(summary.startsWith('The rest follows.'));
        assert.match(summary, /\.\n\n\[Summary shortened/);
    });

    test('a prose acceptance section keeps its room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\nExisting URLs remain valid.\n\n## Notes\n\nNothing else.`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length > allowance - 'Opening sentence. '.length && summary.length <= allowance, `${summary.length}`);
            assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
            assert.ok(summary.endsWith(`\n\nAcceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
            assert.ok(!summary.includes('## Acceptance criteria') && !summary.includes('…'));
        }
        // A prose section is carried once, after the rest of the body.
        const short = `Goal sentence.\n\n## Acceptance criteria\n\nExisting URLs remain valid.\n\n## Notes\n\n${'Note sentence. '.repeat(100)}`;
        const summary = summarizeEpicIssueBody(short, 700);
        assert.ok(summary.startsWith('Goal sentence.\n\n## Notes\n\nNote sentence.'), summary);
        assert.ok(summary.endsWith(`Note sentence.\n\nAcceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
    });

    test('a prose acceptance section under a setext heading keeps its room', () => {
        for (const underline of ['---', '===']) {
            const body = `${'Opening sentence. '.repeat(100)}\n\nAcceptance criteria\n${underline}\n\nExisting URLs remain valid.`;
            for (const allowance of [600, 700]) {
                const summary = summarizeEpicIssueBody(body, allowance);
                assert.ok(summary.length <= allowance, `${summary.length}`);
                assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
                assert.ok(summary.endsWith(`Opening sentence.\n\nAcceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
                assert.ok(!summary.includes(`Acceptance criteria\n${underline}`));
            }
        }
        // Listed criteria under a setext heading are carried once, not also as the raw section.
        const listed = `Goal sentence.\n\nAcceptance criteria\n-------------------\n\n- Existing URLs remain valid.\n\nNotes\n-----\n\n${'Note sentence. '.repeat(100)}`;
        const summary = summarizeEpicIssueBody(listed, 700);
        assert.ok(summary.startsWith('Goal sentence.\n\nNotes\n-----\n\nNote sentence.'), summary);
        assert.ok(summary.endsWith(`Note sentence.\n\nAcceptance criteria:\n- Existing URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
        // A setext heading opening the body is a heading, so the goal paragraph after it is the opening.
        const titled = `Problem\n=======\n\nThe goal is stated here. ${'More detail follows here. '.repeat(100)}`;
        assert.ok(summarizeEpicIssueBody(titled, 700).startsWith('Problem\n=======\n\nThe goal is stated here.'));
    });

    test('a summary with whole sentences below the floor is not continued mid-sentence', () => {
        const body = Array.from({ length: 40 }, (_, line) => `Requirement ${line}: the service does thing ${line} correctly.`).join(' ');
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(summary.length <= EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(!summary.includes('…'), summary);
        const kept = summary.slice(0, -EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length).trimEnd();
        assert.ok(body.startsWith(kept) && kept.endsWith('correctly.'), kept);
        // The next whole sentence would not have fit.
        const next = body.slice(kept.length).trimStart().split('. ')[0];
        assert.ok(summary.length + next.length + 2 > EPIC_ISSUE_SUMMARY_MIN_CHARS);
    });

    test('an incomplete opening ordered-list item is not emitted', () => {
        const summary = summarizeEpicIssueBody(`1. ${'word '.repeat(500)}`, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        // No part of the unfinished item is kept: not its marker, not a prefix of its words.
        assert.equal(summary, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER);
        assert.ok(!summary.includes('word') && !summary.includes('…'));
        const items = `1. First item is complete.\n2. ${'Second item goes on and on '.repeat(40)}`;
        // The first item is whole; the second, with no boundary in reach, is not started.
        const listed = summarizeEpicIssueBody(items, 1_000);
        assert.equal(listed, `1. First item is complete.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`);
    });

    test('with no complete sentence or list item in reach, nothing is cut mid-sentence', () => {
        for (const allowance of [400, 600, 1_000]) {
            assert.equal(summarizeEpicIssueBody('word '.repeat(500), allowance), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER);
        }
        // A goal sentence is kept whole; the unfinished text after it is not continued to reach the floor.
        assert.equal(summarizeEpicIssueBody(`Goal. ${'word '.repeat(500)}`, 600), `Goal.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`);
        assert.equal(summarizeEpicIssueBody('word '.repeat(500), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length - 1), '');
    });

    test('below the floor, later whole sentences that fit are added with the gap marked', () => {
        const long = `${'long '.repeat(140)}ends.`;
        const body = `Goal. ${long} ${'Short one. '.repeat(60)}`;
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(summary.length <= EPIC_ISSUE_SUMMARY_MIN_CHARS, `${summary.length}`);
        // Filled up to less than one more whole sentence short of the floor.
        assert.ok(summary.length > EPIC_ISSUE_SUMMARY_MIN_CHARS - 'Short one. '.length, `${summary.length}`);
        assert.ok(summary.startsWith('Goal.\n[…]\nShort one. Short one.'), summary);
        assert.ok(!summary.includes('long'), 'the sentence that does not fit is left out whole');
        assert.ok(summary.endsWith(`Short one.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // Above the floor, the cut at the first boundary out of reach is kept as it is.
        assert.equal(summarizeEpicIssueBody(`${'Opening sentence. '.repeat(40)}${long} ${'Short one. '.repeat(100)}`, 1_000).includes('[…]'), false);
    });

    test('a mixed acceptance section keeps its prose requirements beside its list items', () => {
        const section = '## Acceptance criteria\n\nExisting URLs remain valid.\n\n- Document usage.\n- [ ] Keep the tests green.\n\nOld links redirect.';
        for (const allowance of [600, 700]) {
            const body = `${'Opening sentence. '.repeat(100).trim()}\n\n${section}\n\n## Notes\n\n${'Note sentence. '.repeat(40)}`;
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length <= allowance, `${summary.length}`);
            assert.ok(summary.endsWith(
                'Acceptance criteria:\nExisting URLs remain valid.\n\n- Document usage.\n- Keep the tests green.\n\nOld links redirect.'
                + `\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`,
            ), summary);
            assert.ok(!summary.includes('## Acceptance criteria') && !summary.includes('[ ]'));
        }
        // List-looking lines inside fenced code stay code, carried as written.
        const fenced = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\n- Document usage.\n\n\`\`\`\n- not an item\n\n\`\`\``;
        assert.ok(summarizeEpicIssueBody(fenced, 700).includes('Acceptance criteria:\n- Document usage.\n\n```\n- not an item\n\n```'));
    });

    test('a heading or fence interrupting an acceptance list without a blank line keeps the text after it', () => {
        const opening = 'Opening sentence. '.repeat(100);
        const cases: Array<[string, string]> = [
            // The reviewer's layout: a subheading straight after the last item, then prose under it.
            ['- Keep URLs.\n### Compatibility\nOld links redirect.', '- Keep URLs.\n\n### Compatibility\nOld links redirect.'],
            ['1. Keep URLs.\n### Compatibility\n2. Old links redirect.', '- Keep URLs.\n\n### Compatibility\n\n- Old links redirect.'],
            ['- Keep URLs.\n```\n- code line\n```\nOld links redirect.', '- Keep URLs.\n\n```\n- code line\n```\nOld links redirect.'],
            // A lazy continuation line still belongs to its item.
            ['- Keep URLs\nworking after the move.\n- Old links redirect.', '- Keep URLs working after the move.\n- Old links redirect.'],
        ];
        for (const [section, criteria] of cases) {
            for (const allowance of [600, 700]) {
                const summary = summarizeEpicIssueBody(`${opening}\n\n## Acceptance criteria\n${section}`, allowance);
                assert.ok(summary.length <= allowance, `${summary.length}`);
                assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
                assert.ok(summary.endsWith(`Opening sentence.\n\nAcceptance criteria:\n${criteria}\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
            }
        }
    });

    test('a heading inside an acceptance list item does not end the section, so the criteria after it keep their room', () => {
        const opening = 'Opening sentence. '.repeat(100);
        const criteria = `Acceptance criteria:\n- Document usage: Examples; Include a working example.\n- Add automated tests.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`;
        const atx = ['## Acceptance criteria', '- Document usage:', '  ## Examples', '  - Include a working example.', '- Add automated tests.'];
        const setext = ['## Acceptance criteria', '- Document usage:', '', '  Examples', '  ---', '  - Include a working example.', '- Add automated tests.'];
        for (const section of [atx, setext]) {
            for (const allowance of [600, 700]) {
                const summary = summarizeEpicIssueBody(`${opening}\n\n${section.join('\n')}`, allowance);
                assert.ok(summary.length <= allowance, `${summary.length}`);
                assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
                assert.ok(summary.endsWith(`Opening sentence.\n\n${criteria}`), summary);
            }
        }
        // A heading outside the list still ends the section: after a paragraph ends the list (nothing continues a
        // heading lazily), and when the section's own heading is inside a list item, a heading in that same item.
        // That paragraph is outside the list but inside the section, so it is kept as written after the list.
        const ended = summarizeEpicIssueBody(`${opening}\n\n## Acceptance criteria\n- First\n  ## Examples\nProse after the list.\n  ## Out of scope\n- Not this\n`, 600);
        assert.ok(ended.endsWith(`Acceptance criteria:\n- First; Examples\n\nProse after the list.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), ended);
        assert.ok(!ended.split('Acceptance criteria:')[1].includes('Not this'), ended);
        const nested = summarizeEpicIssueBody(`${opening}\n\n- Notes:\n  ## Acceptance criteria\n  - First\n  ## Out of scope\n  - Not this\n`, 600);
        assert.ok(nested.endsWith(`Acceptance criteria:\n- First\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), nested);
    });

    test('a summary cut at boundaries above the floor is not filled', () => {
        const body = issueBody(60);
        const summary = summarizeEpicIssueBody(body, 1_200);
        assert.ok(!summary.includes('…'));
    });
});

describe('summarizeEpicIssueBodies', () => {
    test('keeps the order of the bodies and treats a missing body as empty', () => {
        assert.deepEqual(summarizeEpicIssueBodies(['b', null, 'a']), ['b', '', 'a']);
    });

    test('more than 50 long bodies stay within the total budget', () => {
        const summaries = summarizeEpicIssueBodies(new Array(60).fill('Requirement. '.repeat(500)));
        const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
        assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
        const allowance = EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 60;
        for (const summary of summaries) {
            // Whole sentences fill the allowance up to less than one more sentence.
            assert.ok(summary.length <= allowance && summary.length > allowance - 'Requirement. '.length, `${summary.length}`);
            assert.ok(summary.endsWith(`Requirement.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        }
    });

    test('50 long bodies with no boundary in reach stay within the total and are never cut mid-sentence', () => {
        for (const body of ['word '.repeat(500), `1. ${'word '.repeat(500)}`, '😀'.repeat(2000), `a${'😀'.repeat(2000)}`]) {
            const summaries = summarizeEpicIssueBodies(new Array(50).fill(body));
            const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
            assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
            for (const summary of summaries) {
                assert.equal(summary, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER);
                assert.ok(summary.isWellFormed(), 'no surrogate pair is split');
            }
        }
    });
});
