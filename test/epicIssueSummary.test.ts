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

function escape(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A whole summary made of repeated whole `sentence`s, then possibly the
 * excerpt that takes it to the floor (the start of the next sentence ended by
 * `…`, or for a shortfall of a character or two the mark alone), then `after`
 * the opening.
 */
function openingToFloor(sentence: string, after: string): RegExp {
    return new RegExp(`^(?:${escape(sentence)} )*${escape(sentence)}(?: ?[^\\n.]*…)?\\n\\n${escape(after)}$`);
}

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

    test('a list item with a nested child does not end at its own first line', () => {
        const condition = `the target has a verified domain and an approved release ${'and nothing else blocks it '.repeat(25)}`.trim();
        // The parent text alone is no whole item while its nested condition follows, with a blank line between or not.
        assert.equal(cutAtBoundary(`- Enable deployment only if\n  - ${condition}\n- Second item.`, 100), '');
        assert.equal(cutAtBoundary(`- Enable deployment only if\n\n  - ${condition}\n\n- Second item.`, 100), '');
        // A heading indented into the item belongs to it too.
        assert.equal(cutAtBoundary('- Document usage:\n  ## Examples\n  - Include a working example\n- Next', 20), '');
        // A nested child item that ends where a sibling child starts is a whole list item.
        assert.equal(cutAtBoundary('- Parent:\n  - Child one\n  - Child two goes on and on', 25), '- Parent:\n  - Child one');
    });

    test('an HTML comment block is cut whole or not at all', () => {
        const text = 'Intro.\n<!--\n## Acceptance criteria\n- Obsolete.\n-->\nAfter.';
        // Neither the commented heading, its item nor its sentence end is a place to cut.
        assert.equal(cutAtBoundary(text, 49), 'Intro.');
        assert.equal(cutAtBoundary(text, 50), 'Intro.\n<!--\n## Acceptance criteria\n- Obsolete.\n-->');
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
        // At the floor the criteria keep their last whole item; with nothing else left out, the next one is the
        // excerpt that takes the summary to the floor, visibly unfinished.
        const atFloor = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(atFloor.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.match(atFloor, /\n- Criterion number 0 must be satisfied by the change\.\n- Criterion number 1 [^\n.]*…\n\n\[Summary shortened/);
        assert.ok(!atFloor.includes('Criterion number 2'));
    });

    test('fitting criteria keep their room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\n- Preserve compatibility.`;
        const summary = summarizeEpicIssueBody(body, 700);
        assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= 700, `${summary.length}`);
        assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
        assert.ok(summary.endsWith(`Opening sentence.\n\nAcceptance criteria:\n- Preserve compatibility.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // At the floor the opening's whole sentences are followed by the start of the next one, up to the floor
        // exactly; the criteria stay whole after it, so the summary still ends at a list item.
        const atFloor = summarizeEpicIssueBody(body, 600);
        assert.equal(atFloor.length, 600);
        assert.match(atFloor, openingToFloor('Opening sentence.', `Acceptance criteria:\n- Preserve compatibility.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        assert.ok(!atFloor.includes('[…]'));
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
        assert.equal(summary.length, 600);
        assert.ok(!summary.includes('The provider must'), summary);
        assert.ok(summary.startsWith('The rest follows.'));
        // The floor is reached by continuing the kept text, not by starting the unfinished item.
        assert.match(summary, /More detail here\. [^\n.]*…\n\n\[Summary shortened/);
    });

    test('a prose acceptance section keeps its room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\nExisting URLs remain valid.\n\n## Notes\n\nNothing else.`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length > allowance - 'Opening sentence. '.length, `${summary.length}`);
            assert.ok(summary.length <= allowance, `${summary.length}`);
            assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
            assert.ok(summary.endsWith(`\n\nAcceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
            assert.ok(!summary.includes('## Acceptance criteria'));
            // Only at the floor do whole sentences fall short, so only there is the next one excerpted.
            assert.equal(summary.includes('…'), allowance === EPIC_ISSUE_SUMMARY_MIN_CHARS, summary);
            if (allowance === EPIC_ISSUE_SUMMARY_MIN_CHARS) {
                assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
            }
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
                assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
                assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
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

    test('whole sentences short of the floor are taken to it by an excerpt of the next one, marked unfinished', () => {
        const body = Array.from({ length: 40 }, (_, line) => `Requirement ${line}: the service does thing ${line} correctly.`).join(' ');
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(summary.endsWith(`…\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
        const kept = summary.slice(0, -`…\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`.length);
        assert.ok(body.startsWith(kept), kept);
        // Every sentence before the excerpt is whole; the excerpt is the start of the next one, not all of it.
        const whole = kept.slice(0, kept.lastIndexOf('correctly.') + 'correctly.'.length);
        const next = body.slice(whole.length + 1).split('. ')[0];
        assert.ok(kept.length > whole.length && `${next}.`.startsWith(kept.slice(whole.length + 1)) && kept.length < whole.length + 1 + next.length + 1);
        assert.ok(!summary.includes('[…]'));
    });

    test('an unfinished ordered-list item is kept only as the marked excerpt that reaches the floor', () => {
        const item = `1. ${'word '.repeat(500)}`;
        const summary = summarizeEpicIssueBody(item, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.match(summary, /^1\. word word [^\n]*…\n\n\[Summary shortened/);
        // Below the floor it is left out whole: not its marker, not a prefix of its words.
        assert.equal(summarizeEpicIssueBody(item, 500), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER);
        const items = `1. First item is complete.\n2. ${'Second item goes on and on '.repeat(40)}`;
        // The first item is whole; the second is excerpted to the floor, ending at a word with room to spare.
        const listed = summarizeEpicIssueBody(items, 1_000);
        assert.ok(listed.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && listed.length < EPIC_ISSUE_SUMMARY_MIN_CHARS + 'Second '.length, `${listed.length}`);
        assert.match(listed, /^1\. First item is complete\.\n2\. Second item goes on and on (?:\w+ )*\w+…\n\n\[Summary shortened/);
    });

    test('with no complete sentence or list item in reach, the floor is an excerpt marked unfinished', () => {
        const body = 'word '.repeat(500);
        // Below the floor (a plan past 50 issues) nothing is cut inside a sentence.
        assert.equal(summarizeEpicIssueBody(body, 400), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER);
        const atFloor = summarizeEpicIssueBody(body, 600);
        assert.equal(atFloor.length, 600);
        assert.ok(body.startsWith(atFloor.slice(0, -`…\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`.length)));
        assert.ok(atFloor.endsWith(`…\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // With room past the floor, the excerpt ends at the end of a word.
        const roomy = summarizeEpicIssueBody(body, 1_000);
        assert.ok(roomy.length >= 600 && roomy.length < 600 + 'word '.length, `${roomy.length}`);
        assert.ok(roomy.endsWith(`word…\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), roomy);
        // A goal sentence is kept whole and the unfinished text after it is excerpted to the floor.
        const goal = summarizeEpicIssueBody(`Goal. ${body}`, 600);
        assert.equal(goal.length, 600);
        assert.match(goal, /^Goal\. word word [^\n]*…\n\n\[Summary shortened/);
        assert.equal(summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length - 1), '');
    });

    test('below the floor, later whole sentences that fit are added with the gap marked, then an excerpt reaches the floor', () => {
        const long = `${'long '.repeat(140)}ends.`;
        const body = `Goal. ${long} ${'Short one. '.repeat(60)}`;
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        // The sentence that does not fit is left out whole but for the excerpt of its start taking the summary to the
        // floor, where it was left out; the whole short sentences after it are kept.
        assert.match(summary, /^Goal\.(?: (?:long )*(?:l|lo|lon|long)?…)?\n\[…\]\nShort one\. Short one\./);
        assert.ok(!summary.includes('ends.'), 'the sentence that does not fit is never kept whole');
        assert.ok(summary.endsWith(`Short one.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // Above the floor, the cut at the first boundary out of reach is kept as it is.
        assert.equal(summarizeEpicIssueBody(`${'Opening sentence. '.repeat(40)}${long} ${'Short one. '.repeat(100)}`, 1_000).includes('…'), false);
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
                assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
                assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\n${criteria}\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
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
                assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
                assert.match(summary, openingToFloor('Opening sentence.', criteria));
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

    test('a commented-out acceptance section before the real one neither replaces nor hides its criteria', () => {
        const opening = 'Opening sentence. '.repeat(100);
        // The reviewer's case: the commented heading is not the section, so the real one keeps its room.
        const body = `${opening}\n\n<!--\n## Acceptance criteria\n- Obsolete.\n-->\n\n## Acceptance criteria\n\n- Keep URLs working.`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
            assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\n- Keep URLs working.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
            assert.ok(!summary.includes('Obsolete'), summary);
        }
        // Inside the real section, a commented-out heading does not end it and commented items are no criteria.
        const inside = `${opening}\n\n## Acceptance criteria\n- Keep URLs working.\n<!--\n## Old criteria\n- Obsolete.\n-->\n- Old links redirect.\n<!-- - Also obsolete. -->`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(inside, allowance);
            assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
            assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\n- Keep URLs working.\n- Old links redirect.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
            assert.ok(!summary.includes('Obsolete') && !summary.includes('Old criteria'), summary);
        }
        // Left in the rest of the body, the commented section is kept whole or not at all: never an unclosed `<!--`
        // that would read as hiding the real criteria after it.
        const rest = `Goal sentence here.\n\n${'Detail sentence. '.repeat(40)}\n\n<!--\n## Acceptance criteria\n- Obsolete.\n-->\n\n## Acceptance criteria\n\n- Keep URLs working.\n\n## Notes\n\n${'Note. '.repeat(80)}`;
        for (let allowance = 600; allowance < rest.trim().length; allowance += 7) {
            const summary = summarizeEpicIssueBody(rest, allowance);
            assert.ok(summary.endsWith(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER));
            assert.equal(summary.split('<!--').length, summary.split('-->').length, `${allowance}: ${summary}`);
            assert.ok(summary.includes('Acceptance criteria:\n- Keep URLs working.'), `${allowance}: ${summary}`);
        }
        // A comment opening the body with a blank line in it, as issue templates write them, is one block too: the
        // opening never takes its first half, leaving a `<!--` open before the criteria.
        const template = `<!--\nDescribe the problem.\n\n${'Template guidance sentence. '.repeat(30)}\n-->\n\n## Problem\n\n${'The goal is stated here. '.repeat(60)}\n\n## Acceptance criteria\n\n- Keep URLs working.`;
        for (const allowance of [600, 900]) {
            const summary = summarizeEpicIssueBody(template, allowance);
            assert.equal(summary.split('<!--').length, summary.split('-->').length, `${allowance}: ${summary}`);
            assert.ok(summary.endsWith(`Acceptance criteria:\n- Keep URLs working.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), `${allowance}: ${summary}`);
        }
    });

    test('a parent list item is never kept without its nested condition, whether cut or filled', () => {
        const condition = `the target has a verified domain and an approved release ${'and nothing else blocks it '.repeat(25)}`.trim();
        const nested = `- Enable deployment only if\n  - ${condition}.\n- Second item.`;
        const more = `More text. ${'Detail sentence. '.repeat(50)}`;
        const bodies = [
            // The reviewer's case: the list opens the body, so its cut uses the boundaries.
            `${nested}\n\n${more}`,
            // A blank line before the condition keeps it in the item, so the opening is not split there.
            `- Enable deployment only if\n\n  - ${condition}.\n\n- Second item.\n\n${more}`,
            // After the opening, the list is reached by the fill, which uses the same boundaries.
            `Goal. ${'x '.repeat(10)}\n\n${nested}\n\n${more}`,
        ];
        for (const body of bodies) {
            for (const allowance of [600, 700]) {
                const summary = summarizeEpicIssueBody(body, allowance);
                assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
                assert.doesNotMatch(summary, /- Enable deployment only if(?!\n\n? {2}- the target|…)/, summary);
            }
        }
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

    test('50 long bodies with no boundary in reach stay within the total and each summary has the floor', () => {
        for (const body of ['word '.repeat(500), `1. ${'word '.repeat(500)}`, '😀'.repeat(2000), `a${'😀'.repeat(2000)}`]) {
            const summaries = summarizeEpicIssueBodies(new Array(50).fill(body));
            const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
            assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
            for (const summary of summaries) {
                // The reviewer's case: not the marker alone, but the floor exactly, its excerpt marked unfinished.
                assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
                const excerpt = summary.slice(0, -`\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`.length);
                assert.ok(summary.endsWith(`\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`) && excerpt.endsWith('…'));
                assert.ok(body.startsWith(excerpt.replace(/ ?…$/, '')), 'the excerpt is the body as written');
                assert.ok(summary.isWellFormed(), 'no surrogate pair is split');
            }
        }
    });
});
