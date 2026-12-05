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
 * A whole summary made of repeated whole `sentence`s, then `criteria`, then
 * the truncation marker. Only blank space after the kept text, never part of
 * a sentence, may take it up to the floor.
 */
function openingToFloor(sentence: string, criteria: string): RegExp {
    return new RegExp(`^(?:${escape(sentence)} )*${escape(sentence)}\\n\\n${escape(criteria)} *\\n\\n${escape(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER)}$`);
}

/**
 * The kept text of a shortened summary, checking that it is followed by
 * nothing but blank space and the truncation marker, and that no sentence or
 * list item in it is cut and marked `…` (`[…]` stands for whole ones left out).
 */
function keptText(summary: string): string {
    assert.ok(summary.endsWith(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER), summary);
    const before = summary.slice(0, -EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length);
    const kept = before.trimEnd();
    const padding = before.slice(kept.length).replace(/\n\n$/, '');
    assert.match(padding, /^ *$/, 'only blank space is added');
    assert.equal(before, kept ? `${kept}${padding}\n\n` : padding);
    assert.ok(!kept.replaceAll('[…]', '').includes('…'), `no unfinished excerpt: ${kept}`);
    return kept;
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

    test('a fence closes only at a bare run of its character at least as long as the one opening it', () => {
        // A run with text after it, or a shorter run, is a code line; were it read as the closer, the real closer would
        // open a fence hiding the comment after it, and its sentence end would be a place to cut.
        for (const [open, inner, close] of [['```md', '``` example', '```'], ['````md', '```', '````'], ['~~~md', '```', '~~~ ']]) {
            const fence = `${open}\n${inner}\n${close}`;
            const text = `Intro sentence.\n\n${fence}\n\n<!--\nOld note. More old text that goes on.\n-->\n\nAfter the comment.`;
            assert.equal(cutAtBoundary(text, text.indexOf('Old note.') + 'Old note.'.length), `Intro sentence.\n\n${fence}`.trimEnd());
        }
    });

    test('the period of an ordered-list marker is not a sentence end', () => {
        assert.equal(cutAtBoundary(`1. ${'word '.repeat(50)}`, 100), '');
        assert.equal(cutAtBoundary('  12. item text goes on and on', 20), '');
        assert.equal(cutAtBoundary('> 1. quoted item goes on and on', 20), '');
        assert.equal(cutAtBoundary('- 1. nested item goes on and on', 20), '');
        assert.equal(cutAtBoundary('Intro.\n1. First item ends.\n2. Second item goes on', 30), 'Intro.\n1. First item ends.');
        assert.equal(cutAtBoundary('Version 2. The rest goes on and on', 15), 'Version 2.');
    });

    test('the period of an abbreviation is not a sentence end', () => {
        for (const abbreviation of ['e.g.', 'E.g.', 'i.e.', 'cf.', 'vs.', '(e.g.', 'Dr.', 'Fig.']) {
            assert.equal(cutAtBoundary(`Support ${abbreviation} GitHub and the other providers of the plan`, 30), '', abbreviation);
            assert.equal(cutAtBoundary(`Intro. Support ${abbreviation} GitHub and the other providers of the plan`, 40), 'Intro.', abbreviation);
        }
        // One that may also close a sentence ends it unless the text goes on in lower case.
        assert.equal(cutAtBoundary('Support GitHub, GitLab etc. when their APIs are available', 40), '');
        assert.equal(cutAtBoundary('Support GitHub, GitLab etc.\nwhen their APIs are available', 40), '');
        assert.equal(cutAtBoundary('Support GitHub, GitLab etc. Their APIs are all available', 40), 'Support GitHub, GitLab etc.');
        assert.equal(cutAtBoundary('Support GitHub, GitLab etc.\n\n- their APIs are all available', 40), 'Support GitHub, GitLab etc.');
        // Words that only end like an abbreviation are sentence ends.
        assert.equal(cutAtBoundary('Keep the config. The rest goes on and on', 20), 'Keep the config.');
        assert.equal(cutAtBoundary('It takes 5 ms. The rest goes on and on', 20), 'It takes 5 ms.');
    });

    test('a fence opened on a list item line or indented into an item hides its lines up to its close', () => {
        const comment = '<!--\nOld note. More old text that goes on.\n-->';
        // Read as code, the closing run opens no fence over the comment, which is then cut whole or not at all.
        for (const fence of ['- ```text\n  example\n  ```', '1. ~~~\n   example\n   ~~~', '- - ```text\n    example\n    ```', '- item\n\n  - child\n\n    ```text\n    example\n    ```']) {
            const text = `Intro sentence.\n\n${fence}\n\n${comment}\n\nAfter the comment.`;
            assert.equal(cutAtBoundary(text, text.indexOf('Old note.') + 'Old note.'.length), `Intro sentence.\n\n${fence}`, fence);
        }
        // An unclosed fence ends with its list item: the comment after the item is still one unit.
        const unclosed = `Intro sentence.\n\n- \`\`\`text\n  example\n\n${comment}\n\nAfter the comment.`;
        assert.equal(cutAtBoundary(unclosed, unclosed.indexOf('Old note.') + 'Old note.'.length), 'Intro sentence.\n\n- ```text\n  example');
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
        // At the floor the criteria end at their last whole item, and only blank space makes up the floor: the
        // next criterion is not started.
        const atFloor = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(atFloor.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.match(keptText(atFloor), /\n- Criterion number 0 must be satisfied by the change\.$/);
        assert.ok(!atFloor.includes('Criterion number 1'));
    });

    test('fitting criteria keep their room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\n- Preserve compatibility.`;
        const summary = summarizeEpicIssueBody(body, 700);
        assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= 700, `${summary.length}`);
        assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
        assert.ok(summary.endsWith(`Opening sentence.\n\nAcceptance criteria:\n- Preserve compatibility.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // At the floor the opening keeps whole sentences only and the summary ends at the criteria's list item;
        // blank space before the marker takes it to the floor exactly.
        const atFloor = summarizeEpicIssueBody(body, 600);
        assert.equal(atFloor.length, 600);
        assert.match(atFloor, openingToFloor('Opening sentence.', `Acceptance criteria:\n- Preserve compatibility.`));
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
        // The floor is reached without starting the unfinished item or cutting a sentence.
        assert.match(keptText(summary), /More detail here\.$/);
    });

    test('a prose acceptance section keeps its room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\nExisting URLs remain valid.\n\n## Notes\n\nNothing else.`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
            assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
            assert.ok(!summary.includes('## Acceptance criteria'));
            // Whole sentences fill the room to within one; only at the floor does blank space make up the rest.
            const kept = keptText(summary);
            assert.ok(kept.endsWith('\n\nAcceptance criteria:\nExisting URLs remain valid.'), summary);
            if (allowance === EPIC_ISSUE_SUMMARY_MIN_CHARS) {
                assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\nExisting URLs remain valid.`));
            }
            assert.ok(`${kept}\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`.length > allowance - 'Opening sentence. '.length, `${kept.length}`);
            assert.equal(summary === `${kept}\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`, allowance > EPIC_ISSUE_SUMMARY_MIN_CHARS, summary);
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
                assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\nExisting URLs remain valid.`));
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

    test('whole sentences short of the floor are taken to it by blank space, never by part of the next one', () => {
        const body = Array.from({ length: 40 }, (_, line) => `Requirement ${line}: the service does thing ${line} correctly.`).join(' ');
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        // The reviewer's case: the summary ends at the last whole sentence, then the marker.
        const kept = keptText(summary);
        assert.ok(body.startsWith(kept) && kept.endsWith('correctly.'), kept);
        assert.ok(!body.startsWith(`${kept}.`), 'no sentence is cut');
        // The next sentence does not fit whole, so none of it is kept.
        const next = body.slice(kept.length + 1).split('. ')[0];
        assert.ok(`${kept} ${next}.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`.length > EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(!summary.includes('[…]'));
    });

    test('an unfinished ordered-list item is never kept, at the floor or below it', () => {
        const item = `1. ${'word '.repeat(500)}`;
        // Not its marker, not a prefix of its words: at the floor, blank space alone takes the marker to it.
        const summary = summarizeEpicIssueBody(item, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(keptText(summary), '');
        assert.equal(summarizeEpicIssueBody(item, 500), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER);
        const items = `1. First item is complete.\n2. ${'Second item goes on and on '.repeat(40)}`;
        // The first item is whole and the second is left out; with room past the floor the summary stops at it.
        const listed = summarizeEpicIssueBody(items, 1_000);
        assert.equal(listed.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(keptText(listed), '1. First item is complete.');
    });

    test('with no complete sentence or list item in reach, the summary is the marker, at the floor when it holds it', () => {
        const body = 'word '.repeat(500);
        // Below the floor (a plan past 50 issues) nothing is added.
        assert.equal(summarizeEpicIssueBody(body, 400), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER);
        for (const allowance of [600, 1_000]) {
            const atFloor = summarizeEpicIssueBody(body, allowance);
            assert.equal(atFloor.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
            assert.equal(keptText(atFloor), '', 'no part of the unfinished text is kept');
        }
        // A goal sentence is kept whole and the unfinished text after it is left out.
        const goal = summarizeEpicIssueBody(`Goal. ${body}`, 600);
        assert.equal(goal.length, 600);
        assert.equal(keptText(goal), 'Goal.');
        assert.equal(summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length - 1), '');
    });

    test('below the floor, later whole sentences that fit are added with the gap marked', () => {
        const long = `${'long '.repeat(140)}ends.`;
        const body = `Goal. ${long} ${'Short one. '.repeat(60)}`;
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        // The sentence that does not fit is left out whole; the whole short sentences after it are kept.
        const kept = keptText(summary);
        assert.match(kept, /^Goal\.\n\[…\]\n(?:Short one\. )+Short one\.$/);
        assert.ok(!kept.includes('long'), 'the sentence that does not fit is not started');
        // Above the floor, the cut at the first boundary out of reach is kept as it is.
        const above = summarizeEpicIssueBody(`${'Opening sentence. '.repeat(40)}${long} ${'Short one. '.repeat(100)}`, 1_000);
        assert.equal(above, `${keptText(above)}\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`);
    });

    test('a mixed acceptance section keeps its prose requirements beside its list items', () => {
        const section = '## Acceptance criteria\n\nExisting URLs remain valid.\n\n- Document usage.\n- [ ] Keep the tests green.\n\nOld links redirect.';
        for (const allowance of [600, 700]) {
            const body = `${'Opening sentence. '.repeat(100).trim()}\n\n${section}\n\n## Notes\n\n${'Note sentence. '.repeat(40)}`;
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length <= allowance, `${summary.length}`);
            assert.ok(keptText(summary).endsWith(
                'Acceptance criteria:\nExisting URLs remain valid.\n\n- Document usage.\n- Keep the tests green.\n\nOld links redirect.',
            ), summary);
            assert.ok(!summary.includes('## Acceptance criteria') && !summary.includes('[ ]'));
        }
        // List-looking lines inside fenced code stay code, carried as written.
        const fenced = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\n- Document usage.\n\n\`\`\`\n- not an item\n\n\`\`\``;
        assert.ok(summarizeEpicIssueBody(fenced, 700).includes('Acceptance criteria:\n- Document usage.\n\n```\n- not an item\n\n```'));
        // A fence line with text after it does not close the fence, so the code stays whole and the criterion after
        // the real closer is read as one.
        const example = '```markdown\n``` not a closer\n- not an item\n```';
        const inner = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\n- Document usage.\n\n${example}\n\n- [ ] Keep URLs working.`;
        assert.ok(keptText(summarizeEpicIssueBody(inner, 700)).endsWith(`Acceptance criteria:\n- Document usage.\n\n${example}\n\n- Keep URLs working.`));
    });

    test('an acceptance section inside a fenced example neither replaces nor hides the real one', () => {
        const opening = 'Opening sentence. '.repeat(100).trim();
        const example = `## Acceptance criteria\n- ${'An example criterion that goes on and on. '.repeat(20).trim()}`;
        // The reviewer's case, a ``` line with text after it inside the example, and a shorter run inside a longer fence.
        for (const [open, inner, close] of [['```markdown', '``` example', '```'], ['````markdown', '```', '````']]) {
            const body = `${opening}\n\n${open}\n${inner}\n${example}\n${close}\n\n## Acceptance criteria\n\n- Preserve compatibility.`;
            for (const summary of [...summarizeEpicIssueBodies(new Array(50).fill(body)), summarizeEpicIssueBody(body, 700)]) {
                assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= 700, `${summary.length}`);
                assert.ok(keptText(summary).endsWith('\n\nAcceptance criteria:\n- Preserve compatibility.'), summary);
                assert.ok(!summary.includes('example criterion'), summary);
            }
        }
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
                assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\n${criteria}`));
            }
        }
    });

    test('a heading inside an acceptance list item does not end the section, so the criteria after it keep their room', () => {
        const opening = 'Opening sentence. '.repeat(100);
        const criteria = `Acceptance criteria:\n- Document usage: Examples; Include a working example.\n- Add automated tests.`;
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
        assert.ok(keptText(ended).endsWith('Acceptance criteria:\n- First; Examples\n\nProse after the list.'), ended);
        assert.ok(!ended.split('Acceptance criteria:')[1].includes('Not this'), ended);
        const nested = summarizeEpicIssueBody(`${opening}\n\n- Notes:\n  ## Acceptance criteria\n  - First\n  ## Out of scope\n  - Not this\n`, 600);
        assert.ok(keptText(nested).endsWith('Acceptance criteria:\n- First'), nested);
    });

    test('a commented-out acceptance section before the real one neither replaces nor hides its criteria', () => {
        const opening = 'Opening sentence. '.repeat(100);
        // The reviewer's case: the commented heading is not the section, so the real one keeps its room.
        const body = `${opening}\n\n<!--\n## Acceptance criteria\n- Obsolete.\n-->\n\n## Acceptance criteria\n\n- Keep URLs working.`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
            assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\n- Keep URLs working.`));
            assert.ok(!summary.includes('Obsolete'), summary);
        }
        // Inside the real section, a commented-out heading does not end it and commented items are no criteria.
        const inside = `${opening}\n\n## Acceptance criteria\n- Keep URLs working.\n<!--\n## Old criteria\n- Obsolete.\n-->\n- Old links redirect.\n<!-- - Also obsolete. -->`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(inside, allowance);
            assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
            assert.match(summary, openingToFloor('Opening sentence.', `Acceptance criteria:\n- Keep URLs working.\n- Old links redirect.`));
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
            assert.ok(keptText(summary).endsWith('Acceptance criteria:\n- Keep URLs working.'), `${allowance}: ${summary}`);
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
                assert.doesNotMatch(summary, /- Enable deployment only if(?!\n\n? {2}- the target)/, summary);
                keptText(summary);
            }
        }
    });

    test('a summary cut at boundaries above the floor is not filled', () => {
        const body = issueBody(60);
        const summary = summarizeEpicIssueBody(body, 1_200);
        assert.equal(summary, `${keptText(summary)}\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`);
    });

    test('prose acceptance criteria after a fence in a list item are kept', () => {
        const opening = 'Opening sentence. '.repeat(100).trim();
        for (const example of ['- ```text\n  example\n  ```', '- Example:\n  ```text\n  example\n  ```', '1. Example:\n\n   - ~~~\n     ## Acceptance criteria\n     ~~~']) {
            const summary = summarizeEpicIssueBody(`${opening}\n\n${example}\n\n## Acceptance criteria\n\nExisting URLs remain valid.`, 600);
            assert.ok(summary.length <= 600, `${summary.length}`);
            assert.ok(keptText(summary).endsWith('Acceptance criteria:\nExisting URLs remain valid.'), `${example}: ${summary}`);
        }
        // An acceptance list whose item opens with a fence is still a list, and the criterion after it is kept.
        const listed = summarizeEpicIssueBody(`${opening}\n\n## Acceptance criteria\n\n- \`\`\`text\n  ## Notes\n  \`\`\`\n- Existing URLs remain valid.\n\n## Notes\n\nNothing.`, 600);
        assert.ok(keptText(listed).includes('- Existing URLs remain valid.'), listed);
    });

    test('a sentence is not cut or filled from at an abbreviation', () => {
        const providers = Array.from({ length: 80 }, (_, index) => `Provider${index}`).join(', ');
        const sentence = `Support e.g. ${providers} when their APIs are available.`;
        // The one sentence does not fit: none of it is kept, rather than its start up to `e.g.`.
        const alone = summarizeEpicIssueBody(sentence, 600);
        assert.equal(alone.length, 600);
        assert.equal(keptText(alone), '');
        // Filling to the floor skips the sentence whole too, and takes the whole one after it.
        const filled = summarizeEpicIssueBody(`Intro. ${sentence} Later sentence i.e. the last one.`, 600);
        assert.equal(keptText(filled), 'Intro.\n[…]\nLater sentence i.e. the last one.');
    });

    test('a shortened body whose summary carries less than it has reaches the floor', () => {
        // The comment is removed and the rest fits whole, so no kept piece leaves anything out.
        const commented = `Goal.\n\n## Acceptance criteria\n<!-- ${'x'.repeat(1000)} -->\n- Works.`;
        // The criteria as extracted are shorter than the section as written.
        const extracted = `Goal.\n\n## Acceptance criteria\n\n${Array.from({ length: 12 }, (_, index) => `- [ ]${' '.repeat(60)}Criterion ${index}.`).join('\n')}`;
        for (const body of [commented, extracted]) {
            assert.ok(body.length > 600);
            const summary = summarizeEpicIssueBody(body, 600);
            assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
            assert.ok(keptText(summary).startsWith('Goal.\n\nAcceptance criteria:\n- '), summary);
        }
        assert.equal(keptText(summarizeEpicIssueBody(commented, 600)), 'Goal.\n\nAcceptance criteria:\n- Works.');
        // Below the floor nothing is added.
        assert.equal(summarizeEpicIssueBody(commented, 599), `Goal.\n\nAcceptance criteria:\n- Works.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`);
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

    test('50 long bodies with no boundary in reach stay within the total and each summary has the floor, with no text cut', () => {
        for (const body of ['word '.repeat(500), `1. ${'word '.repeat(500)}`, '😀'.repeat(2000), `a${'😀'.repeat(2000)}`]) {
            const summaries = summarizeEpicIssueBodies(new Array(50).fill(body));
            const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
            assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
            for (const summary of summaries) {
                // The floor exactly, and no part of the unfinished text: only blank space before the marker.
                assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
                assert.equal(keptText(summary), '');
            }
        }
    });

    test('50 long bodies whose whole sentences fall short of the floor each have the floor and end at a whole sentence', () => {
        const body = Array.from({ length: 40 }, (_, line) => `Requirement ${line}: the service does thing ${line} correctly.`).join(' ');
        const summaries = summarizeEpicIssueBodies(new Array(50).fill(body));
        assert.ok(summaries.reduce((sum, summary) => sum + summary.length, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        for (const summary of summaries) {
            assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
            const kept = keptText(summary);
            assert.ok(body.startsWith(kept) && kept.endsWith('correctly.') && !body.startsWith(`${kept}.`), kept);
        }
    });

    test('50 long bodies that fit once their comments are removed stay within the total and each summary has the floor', () => {
        const body = `Goal.\n\n## Acceptance criteria\n<!-- ${'x'.repeat(1000)} -->\n- Works.`;
        const summaries = summarizeEpicIssueBodies(new Array(50).fill(body));
        assert.ok(summaries.reduce((sum, summary) => sum + summary.length, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        for (const summary of summaries) {
            assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
            assert.equal(keptText(summary), 'Goal.\n\nAcceptance criteria:\n- Works.');
        }
    });
});
