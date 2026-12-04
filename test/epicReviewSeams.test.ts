/**
 * Epic seam files and unreviewed commits (issue #4004): pure classification,
 * rendering and caps, diff budget retention order, and the GitHub loader's
 * failure fallback.
 */
import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EpicReviewContext } from '@propr/core';

const {
    findEpicSeamFiles, findUnreviewedEpicCommits, formatEpicSeams, epicPriorityFiles, collectEpicSeams, clearEpicSeamsCache,
    EPIC_SEAM_FILES_MAX, EPIC_UNREVIEWED_COMMITS_MAX, COMMIT_FILES_ENDPOINT_MAX, commitAuthorKey,
} = await import('../src/jobs/epicReviewSeams.js');
const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { preparePRDiff, assemblePRDiff } = await import('../src/jobs/prDiffFormatting.js');

type IssuePull = Parameters<typeof findEpicSeamFiles>[1][number];

function pull(issueNumber: number, files: string[], extra: Partial<IssuePull> = {}): IssuePull {
    return { issueNumber, prNumber: issueNumber + 100, files, mergeCommitSha: `merge-${issueNumber}`, commits: [], ...extra };
}

describe('classification', () => {
    test('a file changed by two merged issue PRs is a seam with both issue numbers; one changed by one is not', () => {
        const seams = findEpicSeamFiles(['packages/api/x.ts', 'src/only-a.ts', 'src/three.ts'], [
            pull(3548, ['packages/api/x.ts', 'src/three.ts']),
            pull(3543, ['packages/api/x.ts', 'src/only-a.ts', 'src/three.ts']),
            pull(3550, ['src/three.ts', 'not/in/epic/diff.ts']),
        ]);
        assert.deepEqual(seams, [
            { path: 'src/three.ts', issues: [3543, 3548, 3550] },
            { path: 'packages/api/x.ts', issues: [3543, 3548] },
        ]);
        assert.match(formatEpicSeams({ seamFiles: seams, unreviewedCommits: [] }), /^- packages\/api\/x\.ts — #3543, #3548$/m);
    });

    test('squash and merge commits of issue PRs and a merged PR\'s own commits are reviewed; everything else is not', () => {
        const commits = [
            { sha: 'squash-1', message: 'Issue 1 (#101)', parentCount: 1 },
            { sha: 'pr2-a', message: 'wip on issue 2', parentCount: 1 },
            { sha: 'merge-2', message: 'Merge pull request #102', parentCount: 2 },
            { sha: 'direct', message: 'Fix the build\n\nlong body', parentCount: 1 },
            { sha: 'base-update', message: "Merge branch 'main' into epic", parentCount: 2 },
        ];
        const unreviewed = findUnreviewedEpicCommits(commits, [
            pull(1, [], { mergeCommitSha: 'squash-1' }),
            pull(2, [], { mergeCommitSha: 'merge-2', commits: [{ sha: 'pr2-a' }] }),
        ]);
        assert.deepEqual(unreviewed, [
            { sha: 'direct', subject: 'Fix the build', merge: false },
            { sha: 'base-update', subject: "Merge branch 'main' into epic", merge: true },
        ]);
    });

    const dev = (date: string) => commitAuthorKey({ name: 'Dev', email: 'dev@example.com', date });
    const github = commitAuthorKey({ name: 'GitHub', email: 'noreply@github.com', date: '2026-12-04T12:00:00Z' });

    test('every rewritten commit of a rebase-merged issue PR is reviewed, not just its last', () => {
        // Issue PR 1 had three commits; rebase-and-merge rewrote them to rebased-a..c and reported rebased-c as its merge commit.
        const own = [
            { sha: 'orig-a', message: 'Add the parser', author: dev('2026-12-01T10:00:00Z') },
            { sha: 'orig-b', message: 'Handle empty input\n\nBody', author: dev('2026-12-01T11:00:00Z') },
            { sha: 'orig-c', message: 'Tests', author: dev('2026-12-01T12:00:00Z') },
        ];
        const commits = [
            { sha: 'rebased-a', message: 'Add the parser', parentCount: 1, parents: ['root'], author: own[0].author },
            { sha: 'rebased-b', message: 'Handle empty input\n\nBody\n', parentCount: 1, parents: ['rebased-a'], author: own[1].author },
            { sha: 'rebased-c', message: 'Tests', parentCount: 1, parents: ['rebased-b'], author: own[2].author },
            { sha: 'squash-2', message: 'Issue 2 (#102)', parentCount: 1, author: github },
            // A direct commit by the same author with a reused subject but a different author date stays unreviewed.
            { sha: 'direct', message: 'Tests', parentCount: 1, author: dev('2026-12-03T09:00:00Z') },
        ];
        const unreviewed = findUnreviewedEpicCommits(commits, [
            pull(1, [], { mergeCommitSha: 'rebased-c', commits: own }),
            pull(2, [], { mergeCommitSha: 'squash-2', commits: [{ sha: 'pr2-a', message: 'wip', author: dev('2026-12-02T10:00:00Z') }] }),
        ]);
        assert.deepEqual(unreviewed, [{ sha: 'direct', subject: 'Tests', merge: false }]);
    });

    test('a later commit with a rewritten commit\'s author, date and message stays unreviewed: copies are attributed one to one', () => {
        // Issue PR 1 was rebase-merged (rebased-a, rebased-b); after a revert, orig-a was cherry-picked again with a
        // different conflict resolution, keeping its author, author date and message.
        const own = [
            { sha: 'orig-a', message: 'Add the parser', author: dev('2026-12-01T10:00:00Z') },
            { sha: 'orig-b', message: 'Tests', author: dev('2026-12-01T12:00:00Z') },
        ];
        const commits = [
            { sha: 'rebased-a', message: 'Add the parser', parentCount: 1, parents: ['root'], author: own[0].author },
            { sha: 'rebased-b', message: 'Tests', parentCount: 1, parents: ['rebased-a'], author: own[1].author },
            { sha: 'revert', message: 'Revert "Add the parser"', parentCount: 1, author: dev('2026-12-03T09:00:00Z') },
            { sha: 'cherry-pick', message: 'Add the parser', parentCount: 1, author: own[0].author },
        ];
        assert.deepEqual(findUnreviewedEpicCommits(commits, [pull(1, [], { mergeCommitSha: 'rebased-b', commits: own })]), [
            { sha: 'revert', subject: 'Revert "Add the parser"', merge: false },
            { sha: 'cherry-pick', subject: 'Add the parser', merge: false },
        ]);

        // Two identical own commits take one copy each; a third copy stays unreviewed.
        const twin = [{ sha: 'orig-1', message: 'Bump', author: dev('2026-12-01T10:00:00Z') }, { sha: 'orig-2', message: 'Bump', author: dev('2026-12-01T10:00:00Z') }];
        const twins = [
            { sha: 'copy-1', message: 'Bump', parentCount: 1, parents: ['root'], author: twin[0].author },
            { sha: 'copy-2', message: 'Bump', parentCount: 1, parents: ['copy-1'], author: twin[0].author },
            { sha: 'copy-3', message: 'Bump', parentCount: 1, parents: ['copy-2'], author: twin[0].author },
        ];
        assert.deepEqual(findUnreviewedEpicCommits(twins, [pull(1, [], { mergeCommitSha: 'copy-2', commits: twin })])?.map(commit => commit.sha), ['copy-3']);
    });

    test('a rebase-merged issue PR whose rewritten commits cannot all be matched gives no classification', () => {
        const own = [
            { sha: 'orig-a', message: 'Add the parser', author: dev('2026-12-01T10:00:00Z') },
            { sha: 'orig-b', message: 'Tests', author: dev('2026-12-01T12:00:00Z') },
        ];
        // The rewritten copy of orig-a lost its identity (its message was changed), so it cannot be attributed.
        const commits = [
            { sha: 'rebased-a', message: 'Add the parser\n\nSigned-off-by: Dev', parentCount: 1, parents: ['root'], author: own[0].author },
            { sha: 'rebased-b', message: 'Tests', parentCount: 1, parents: ['rebased-a'], author: own[1].author },
        ];
        assert.equal(findUnreviewedEpicCommits(commits, [pull(1, [], { mergeCommitSha: 'rebased-b', commits: own })]), null);
        // A chain whose parent link is unknown cannot be verified either.
        const unlinked = commits.map(commit => ({ ...commit, message: commit.sha === 'rebased-a' ? 'Add the parser' : commit.message, parents: undefined }));
        assert.equal(findUnreviewedEpicCommits(unlinked, [pull(1, [], { mergeCommitSha: 'rebased-b', commits: own })]), null);
    });

    test('a squash-merged multi-commit issue PR is not mistaken for a rebase', () => {
        const own = [
            { sha: 'orig-a', message: 'Add the parser', author: dev('2026-12-01T10:00:00Z') },
            { sha: 'orig-b', message: 'Tests', author: dev('2026-12-01T12:00:00Z') },
        ];
        const commits = [
            { sha: 'squash-1', message: 'Issue 1 (#101)\n\n* Add the parser\n* Tests', parentCount: 1, author: dev('2026-12-04T12:00:00Z') },
            { sha: 'direct', message: 'Resolve conflict', parentCount: 1, author: dev('2026-12-04T13:00:00Z') },
        ];
        assert.deepEqual(findUnreviewedEpicCommits(commits, [pull(1, [], { mergeCommitSha: 'squash-1', commits: own })]),
            [{ sha: 'direct', subject: 'Resolve conflict', merge: false }]);
    });

    test('a direct cherry-pick of an issue commit made before the issue PR squash-merged stays unreviewed', () => {
        const own = [
            { sha: 'orig-a', message: 'Add the parser', author: dev('2026-12-01T10:00:00Z') },
            { sha: 'orig-b', message: 'Tests', author: dev('2026-12-01T12:00:00Z') },
        ];
        // orig-a was cherry-picked onto the epic branch (resolving a conflict) before the issue PR squash-merged:
        // the pick keeps orig-a's author, author date and message under a new SHA.
        const commits = [
            { sha: 'picked-a', message: 'Add the parser', parentCount: 1, parents: ['root'], author: own[0].author },
            { sha: 'squash-1', message: 'Issue 1 (#101)\n\n* Add the parser\n* Tests', parentCount: 1, parents: ['picked-a'], author: dev('2026-12-04T12:00:00Z') },
        ];
        const unreviewed = findUnreviewedEpicCommits(commits, [pull(1, [], { mergeCommitSha: 'squash-1', commits: own })]);
        assert.deepEqual(unreviewed, [{ sha: 'picked-a', subject: 'Add the parser', merge: false }]);
    });

    test('a single-commit issue PR squash-merged with its author date and a rewritten subject keeps every list', () => {
        // GitHub's squash of a one-commit pull request: same author and author date, subject suffixed with (#N),
        // as returned by GET /repos/{owner}/{repo}/pulls/{pull_number}/commits and the epic PR's commit list.
        const ownPayload = { sha: 'c0ffee1', commit: { message: 'Add the parser', author: { name: 'Dev', email: 'dev@example.com', date: '2026-12-01T10:00:00Z' } } };
        const squashPayload = { sha: 'squash-1', parents: [{ sha: 'root' }],
            commit: { message: 'Add the parser (#101)', author: { name: 'Dev', email: 'dev@example.com', date: '2026-12-01T10:00:00Z' } } };
        const own = [{ sha: ownPayload.sha, message: ownPayload.commit.message, author: commitAuthorKey(ownPayload.commit.author) }];
        const commits = [
            { sha: squashPayload.sha, message: squashPayload.commit.message, parentCount: 1, parents: ['root'], author: commitAuthorKey(squashPayload.commit.author) },
            { sha: 'direct', message: 'Fix the build', parentCount: 1, parents: ['squash-1'], author: dev('2026-12-04T13:00:00Z') },
        ];
        assert.deepEqual(findUnreviewedEpicCommits(commits, [pull(1, [], { mergeCommitSha: 'squash-1', commits: own })]),
            [{ sha: 'direct', subject: 'Fix the build', merge: false }]);
    });

    test('a file edited by one issue and renamed by another is a seam under its final name', () => {
        const pulls = [
            pull(1, ['src/old.ts', 'src/other.ts']),
            pull(2, ['src/new.ts', 'src/old.ts'], { renames: [{ from: 'src/old.ts', to: 'src/new.ts' }] }),
        ];
        assert.deepEqual(findEpicSeamFiles(['src/new.ts', 'src/other.ts'], pulls), [{ path: 'src/new.ts', issues: [1, 2] }]);
        // In either plan order, and along a chain of renames.
        assert.deepEqual(findEpicSeamFiles(['src/new.ts', 'src/other.ts'], [...pulls].reverse()), [{ path: 'src/new.ts', issues: [1, 2] }]);
        const chained = [
            pull(1, ['src/a.ts']),
            pull(2, ['src/b.ts', 'src/a.ts'], { renames: [{ from: 'src/a.ts', to: 'src/b.ts' }] }),
            pull(3, ['src/c.ts', 'src/b.ts'], { renames: [{ from: 'src/b.ts', to: 'src/c.ts' }] }),
        ];
        assert.deepEqual(findEpicSeamFiles(['src/c.ts'], chained), [{ path: 'src/c.ts', issues: [1, 2, 3] }]);
        // A path renamed away from the epic diff, or a rename cycle, contributes nothing.
        assert.deepEqual(findEpicSeamFiles(['src/x.ts'], [pull(1, ['src/a.ts'], { renames: [{ from: 'src/a.ts', to: 'src/b.ts' }] }),
            pull(2, ['src/b.ts'], { renames: [{ from: 'src/b.ts', to: 'src/a.ts' }] })]), []);
    });

    test('unreviewed commits render with SHA, subject and files; a merge commit with the files it resolved', () => {
        const text = formatEpicSeams({ seamFiles: [], unreviewedCommits: [
            { sha: '0123456789abcdef', subject: 'Fix the build', merge: false, files: ['src/a.ts', 'src/b.ts'] },
            { sha: 'fedcba9876543210', subject: "Merge branch 'main'", merge: true, files: null },
            { sha: 'aaaaaaaaaaaaaaaa', subject: "Merge branch 'main' again", merge: true, files: ['src/conflict.ts'] },
            { sha: 'bbbbbbbbbbbbbbbb', subject: 'Clean merge', merge: true, files: [] },
        ] });
        assert.ok(text.includes('- 0123456789ab Fix the build — files: src/a.ts, src/b.ts'));
        assert.ok(text.includes("- fedcba987654 Merge branch 'main' — merge commit; the files it resolved could not be determined"));
        assert.ok(text.includes("- aaaaaaaaaaaa Merge branch 'main' again — merge commit; resolved files (differ from every parent): src/conflict.ts"));
        assert.ok(text.includes('- bbbbbbbbbbbb Clean merge — merge commit; it resolved no file of the epic diff'));
    });

    test('lists are capped with a count of what was left out', () => {
        const seamFiles = Array.from({ length: EPIC_SEAM_FILES_MAX + 7 }, (_, i) => ({ path: `f${i}.ts`, issues: [1, 2] }));
        const unreviewedCommits = Array.from({ length: EPIC_UNREVIEWED_COMMITS_MAX + 5 }, (_, i) => ({ sha: `c${i}`, subject: 's', merge: false, files: [] }));
        const text = formatEpicSeams({ seamFiles, unreviewedCommits });
        assert.equal(text.split('\n').filter(line => / — #1, #2$/.test(line)).length, EPIC_SEAM_FILES_MAX);
        assert.ok(text.includes('- …and 7 more seam files'));
        assert.ok(text.includes(`— ${EPIC_UNREVIEWED_COMMITS_MAX + 5}:`));
        assert.ok(text.includes('- …and 5 more unreviewed commits'));
    });

    test('priority files are seam files plus changed files of unreviewed commits', () => {
        const priority = epicPriorityFiles({
            seamFiles: [{ path: 'seam.ts', issues: [1, 2] }],
            unreviewedCommits: [{ sha: 'c', subject: 's', merge: false, files: ['direct.ts', 'reverted.ts'] }, { sha: 'm', subject: 'm', merge: true, files: null }],
        }, ['seam.ts', 'direct.ts', 'other.ts']);
        assert.deepEqual([...priority].sort(), ['direct.ts', 'seam.ts']);
    });

    test('every unreviewed commit\'s files are priority files, beyond the display cap', () => {
        const unreviewedCommits = Array.from({ length: EPIC_UNREVIEWED_COMMITS_MAX + 1 }, (_, i) => ({
            sha: `c${i}`, subject: 's', merge: false, files: i === EPIC_UNREVIEWED_COMMITS_MAX ? ['late.ts'] : ['early.ts'],
        }));
        const priority = epicPriorityFiles({ seamFiles: [], unreviewedCommits }, ['early.ts', 'late.ts']);
        assert.deepEqual([...priority].sort(), ['early.ts', 'late.ts']);
        assert.ok(formatEpicSeams({ seamFiles: [], unreviewedCommits }).includes('- …and 1 more unreviewed commits'));
    });

    test('every seam file is a priority file, beyond the display cap', () => {
        const seamFiles = Array.from({ length: EPIC_SEAM_FILES_MAX + 1 }, (_, i) => ({ path: `seam${i}.ts`, issues: [1, 2] }));
        const priority = epicPriorityFiles({ seamFiles, unreviewedCommits: [] }, seamFiles.map(seam => seam.path));
        assert.equal(priority.size, EPIC_SEAM_FILES_MAX + 1);
        assert.ok(priority.has(`seam${EPIC_SEAM_FILES_MAX}.ts`));
    });
});

function file(filename: string, lines: number) {
    const patch = `@@ -1 +1,${lines} @@\n${Array.from({ length: lines }, (_, i) => `+line ${i} of ${filename}`).join('\n')}`;
    return { filename, status: 'modified', additions: lines, deletions: 0, patch };
}

function options(overrides: Record<string, unknown> = {}) {
    return {
        pullRequestNumber: 900, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'spec',
        repoOwner: 'integry', repoName: 'propr', epicPlan: 'Plan: Epic', ...overrides,
    };
}

describe('budget retention', () => {
    const files = [file('src/small-a.ts', 5), file('src/small-b.ts', 6), file('src/seam.ts', 60), file('docs/guide.md', 3)];

    test('without a priority set, retention follows the existing order', () => {
        const prepared = preparePRDiff(files, 4_000_000);
        assert.deepEqual(prepared.files.map(f => f.filename), ['src/small-a.ts', 'src/small-b.ts', 'src/seam.ts', 'docs/guide.md']);
        const full = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prepared });
        assert.deepEqual(full.budgetOmittedFiles, []);
        const withEmptySet = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: { ...prepared, priorityFiles: new Set() } });
        assert.equal(withEmptySet.prompt, full.prompt);
    });

    test('when the whole diff fits, the diff text is unchanged by the priority set', () => {
        const prepared = preparePRDiff(files, 4_000_000);
        const plain = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prepared });
        const prioritised = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: { ...prepared, priorityFiles: new Set(['src/seam.ts']) } });
        assert.equal(prioritised.prompt, plain.prompt);
    });

    test('under a tight budget, seam files are kept ahead of other files of the same tier and omissions are reported', () => {
        const prepared = preparePRDiff(files, 4_000_000);
        const fullPrompt = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prepared });
        const seamSection = prepared.files.find(f => f.filename === 'src/seam.ts')!.section;
        // Room for the seam file but not for every file.
        const budget = fullPrompt.estimatedTokens - Math.ceil(seamSection.length / 8);

        const plain = buildReviewPromptWithinBudget(options(), budget, '', { preparedDiff: prepared });
        assert.ok(plain.budgetOmittedFiles.includes('src/seam.ts'), 'without priority the larger file is dropped first');

        const prioritised = buildReviewPromptWithinBudget(options(), budget, '', { preparedDiff: { ...prepared, priorityFiles: new Set(['src/seam.ts']) } });
        assert.ok(!prioritised.budgetOmittedFiles.includes('src/seam.ts'), 'the seam file is retained');
        assert.ok(prioritised.budgetOmittedFiles.length > 0);
        for (const omitted of prioritised.budgetOmittedFiles) assert.ok(prioritised.prompt.includes(`  - ${omitted}`), `${omitted} is named as omitted`);
        // The retained diff keeps its original order.
        const assembled = assemblePRDiff(prepared, new Set(prepared.files.map(f => f.filename).filter(name => !prioritised.budgetOmittedFiles.includes(name))));
        assert.ok(prioritised.prompt.includes(assembled.diff));
    });

    test('a seam file past the display cap is still kept ahead of an ordinary file of the same tier', () => {
        const prepared = preparePRDiff(files, 4_000_000);
        const fullPrompt = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prepared });
        const seamSection = prepared.files.find(f => f.filename === 'src/seam.ts')!.section;
        const budget = fullPrompt.estimatedTokens - Math.ceil(seamSection.length / 8);
        // src/seam.ts is the 101st seam: listed only in the "…and N more" count.
        const seamFiles = [
            ...Array.from({ length: EPIC_SEAM_FILES_MAX }, (_, i) => ({ path: `aaa/seam${i}.ts`, issues: [1, 2, 3] })),
            { path: 'src/seam.ts', issues: [1, 2] },
        ];
        const report = { seamFiles, unreviewedCommits: [] };
        assert.ok(formatEpicSeams(report).includes('- …and 1 more seam files'));
        const priorityFiles = epicPriorityFiles(report, [...seamFiles.map(seam => seam.path), ...prepared.files.map(f => f.filename)]);
        const prioritised = buildReviewPromptWithinBudget(options(), budget, '', { preparedDiff: { ...prepared, priorityFiles } });
        assert.ok(!prioritised.budgetOmittedFiles.includes('src/seam.ts'), 'the seam beyond the display cap is retained');
        assert.ok(prioritised.budgetOmittedFiles.length > 0);
    });

    test('under the diff size guard, a seam file is kept ahead of ordinary files of its tier and display order holds', () => {
        const sizes = new Map(preparePRDiff(files, 4_000_000).files.map(f => [f.filename, f.section.length]));
        // Either the seam or both small source files fit the guard, but not all of them.
        const guard = sizes.get('src/seam.ts')! + sizes.get('src/small-a.ts')!;
        assert.ok(guard < sizes.get('src/seam.ts')! + sizes.get('src/small-a.ts')! + sizes.get('src/small-b.ts')!);

        const plain = preparePRDiff(files, guard);
        assert.deepEqual(plain.ioGuardOmittedFiles, ['src/seam.ts'], 'without priority the guard drops the larger file');

        const prioritised = preparePRDiff(files, guard, new Set(['src/seam.ts']));
        assert.deepEqual(prioritised.files.map(f => f.filename), ['src/small-a.ts', 'src/seam.ts'], 'kept files stay in size order');
        assert.deepEqual(prioritised.ioGuardOmittedFiles, ['src/small-b.ts', 'docs/guide.md'], 'omissions are reported in size order');
        assert.deepEqual([...prioritised.priorityFiles!], ['src/seam.ts']);
        const prompt = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prioritised });
        assert.ok(prompt.prompt.includes('+line 0 of src/seam.ts'));
        assert.deepEqual(prompt.ioGuardOmittedFiles, ['src/small-b.ts', 'docs/guide.md']);
        for (const omitted of prompt.ioGuardOmittedFiles) assert.ok(prompt.prompt.includes(`  - ${omitted}`), `${omitted} is named as omitted`);

        // A priority file in a lower tier does not displace a higher tier under the guard either.
        const docsFirst = preparePRDiff(files, guard, new Set(['docs/guide.md']));
        assert.deepEqual(docsFirst.files.map(f => f.filename), plain.files.map(f => f.filename));
        // An empty priority set changes nothing.
        assert.deepEqual(preparePRDiff(files, guard, new Set()), plain);
    });

    test('a priority file never jumps ahead of a higher-priority tier', () => {
        // A large source file and a priority docs file of a lower tier; the budget keeps only one of them.
        const tiered = [file('src/core.ts', 40), file('docs/guide.md', 40)];
        const prepared = preparePRDiff(tiered, 4_000_000);
        const docs = prepared.files.find(f => f.filename === 'docs/guide.md')!;
        const source = prepared.files.find(f => f.filename === 'src/core.ts')!;
        assert.ok(docs.tier! > source.tier!);
        const fullPrompt = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prepared });
        const budget = fullPrompt.estimatedTokens - Math.ceil(docs.section.length / 8);
        const prioritised = buildReviewPromptWithinBudget(options(), budget, '', { preparedDiff: { ...prepared, priorityFiles: new Set(['docs/guide.md']) } });
        assert.deepEqual(prioritised.budgetOmittedFiles, ['docs/guide.md'], 'the higher tier keeps its file; the lower-tier priority file is omitted');
        assert.ok(prioritised.prompt.includes('+line 0 of src/core.ts'));
        assert.ok(!prioritised.prompt.includes('+line 0 of docs/guide.md'));
    });
});

describe('epic seams section', () => {
    test('renders after the plan and is trimmed before the plan', () => {
        const seams = 'Seam files — 1:\n- a.ts — #1, #2';
        const prompt = buildReviewPrompt(options({ epicSeams: seams }));
        assert.ok(prompt.indexOf('EPIC SEAMS') > prompt.indexOf('EPIC PLAN AND PROGRESS'));
        assert.ok(prompt.includes(seams));
        assert.ok(!buildReviewPrompt(options()).includes('EPIC SEAMS'));

        const big = options({ epicSeams: `${seams}\n${'- x.ts — #1, #2\n'.repeat(2000)}`, epicPlan: 'Plan: Epic\n' + 'p '.repeat(200) });
        const full = buildReviewPromptWithinBudget(big, 1_000_000);
        const trimmed = buildReviewPromptWithinBudget(big, full.estimatedTokens - 1000);
        assert.ok(trimmed.truncatedSections.includes('epic seam files and unreviewed commits'));
        assert.ok(!trimmed.truncatedSections.includes('epic plan and progress'));
    });
});

interface Call { route: string; params: Record<string, unknown> }

function fakeGitHub(handlers: Record<string, (params: Record<string, unknown>) => unknown>, calls: Call[] = []) {
    const handle = (route: string, params: Record<string, unknown>) => {
        calls.push({ route, params });
        const handler = handlers[route];
        if (!handler) throw new Error(`unexpected ${route}`);
        return handler(params);
    };
    return {
        calls,
        request: async (route: string, params: Record<string, unknown>) => ({ data: handle(route, params) }),
        paginate: async (route: string, params: Record<string, unknown>) => handle(route, params) as unknown[],
    };
}

const logs: Array<{ level: string; message: string }> = [];
const logger = {
    info: (_: unknown, message: string) => logs.push({ level: 'info', message }),
    warn: (_: unknown, message: string) => logs.push({ level: 'warn', message }),
    debug: () => undefined,
} as unknown as Parameters<typeof collectEpicSeams>[2]['logger'];

const context: Pick<EpicReviewContext, 'prNumber' | 'issues'> = {
    prNumber: 900,
    issues: [
        { issueNumber: 1, title: 'a', body: '', dependsOn: [], prNumber: 101, progress: 'merged', review: null },
        { issueNumber: 2, title: 'b', body: '', dependsOn: [], prNumber: 102, progress: 'merged', review: null },
        { issueNumber: 3, title: 'c', body: '', dependsOn: [], prNumber: 103, progress: 'in_progress', review: null },
    ],
};

function epicHandlers(overrides: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
    return {
        'GET /repos/{owner}/{repo}/pulls/{pull_number}': (p: Record<string, unknown>) => ({ merged: true, merge_commit_sha: `squash-${p.pull_number}`, head: { sha: `head-${p.pull_number}` } }),
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/files': (p: Record<string, unknown>) => (p.pull_number === 101
            ? [{ filename: 'src/shared.ts' }, { filename: 'src/a.ts' }]
            : [{ filename: 'src/shared.ts' }, { filename: 'src/b.ts' }]),
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits': (p: Record<string, unknown>) => (p.pull_number === 900
            ? [
                { sha: 'squash-101', commit: { message: 'a (#101)' }, parents: [{}] },
                { sha: 'direct-1', commit: { message: 'Resolve conflict' }, parents: [{}] },
                { sha: 'squash-102', commit: { message: 'b (#102)' }, parents: [{}] },
                { sha: 'base-merge', commit: { message: "Merge branch 'main'" }, parents: [{}, {}] },
            ]
            : [{ sha: `own-${p.pull_number}` }]),
        'GET /repos/{owner}/{repo}/commits/{ref}': () => ({ files: [{ filename: 'src/a.ts' }, { filename: 'src/c.ts' }] }),
        ...overrides,
    };
}

describe('collectEpicSeams', () => {
    beforeEach(() => { clearEpicSeamsCache(); logs.length = 0; });

    test('reads merged issue PRs and the epic commits, then lists seams and unreviewed commits', async () => {
        const github = fakeGitHub(epicHandlers());
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts'], logger });
        assert.ok(seams);
        assert.ok(seams.text.includes('- src/shared.ts — #1, #2'));
        assert.ok(seams.text.includes('- direct-1 Resolve conflict — files: src/a.ts, src/c.ts'));
        assert.ok(seams.text.includes("- base-merge Merge branch 'main' — merge commit"));
        assert.ok(!seams.text.includes('squash-101') && !seams.text.includes('squash-102'));
        assert.deepEqual([...seams.priorityFiles].sort(), ['src/a.ts', 'src/c.ts', 'src/shared.ts']);
        // The in-progress issue's pull request is not read; a merge commit without parent SHAs has no resolution read.
        assert.ok(!github.calls.some(call => call.params.pull_number === 103));
        assert.deepEqual(github.calls.filter(call => call.route === 'GET /repos/{owner}/{repo}/commits/{ref}').map(call => call.params.ref), ['direct-1']);
    });

    test('an edit in one issue PR followed by a rename in another is a seam file with priority under the final name', async () => {
        const github = fakeGitHub(epicHandlers({
            'GET /repos/{owner}/{repo}/pulls/{pull_number}/files': (p: Record<string, unknown>) => (p.pull_number === 101
                ? [{ filename: 'src/old.ts' }]
                : [{ filename: 'src/new.ts', previous_filename: 'src/old.ts' }]),
        }));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/new.ts'], logger });
        assert.ok(seams);
        assert.ok(seams.text.includes('- src/new.ts — #1, #2'));
        assert.ok(seams.priorityFiles.has('src/new.ts'));
    });

    test('issue PR files and commits are cached per pull request and head SHA', async () => {
        const github = fakeGitHub(epicHandlers());
        const params = { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts'], logger };
        await collectEpicSeams(github, context, params);
        const filesCalls = () => github.calls.filter(call => call.route.endsWith('/files')).length;
        assert.equal(filesCalls(), 2);
        await collectEpicSeams(github, context, params);
        assert.equal(filesCalls(), 2);
    });

    test('an epic PR past the 250-commit endpoint limit is read in full through the base...head comparison', async () => {
        const many = Array.from({ length: 260 }, (_, i) => ({ sha: `c${i}`, commit: { message: `commit ${i}` }, parents: [{}] }));
        many[255] = { sha: 'late-direct', commit: { message: 'Late integration fix' }, parents: [{}] };
        const reviewedShas = many.map(commit => commit.sha).filter(sha => sha !== 'late-direct');
        const github = fakeGitHub(epicHandlers({
            'GET /repos/{owner}/{repo}/pulls/{pull_number}': (p: Record<string, unknown>) => (p.pull_number === 900
                ? { base: { sha: 'epic-base' }, head: { sha: 'epic-head' } }
                : { merged: true, merge_commit_sha: `squash-${p.pull_number}`, head: { sha: `head-${p.pull_number}` } }),
            'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits': (p: Record<string, unknown>) => (p.pull_number === 900
                ? many.slice(0, 250)
                // Each issue PR stays under the endpoint limit; together they own every commit but the direct one.
                : (p.pull_number === 101 ? reviewedShas.slice(0, 200) : reviewedShas.slice(200)).map(sha => ({ sha }))),
            'GET /repos/{owner}/{repo}/compare/{basehead}': (p: Record<string, unknown>) => {
                assert.equal(p.basehead, 'epic-base...epic-head');
                const page = p.page as number;
                const size = p.per_page as number;
                return { total_commits: many.length, commits: many.slice((page - 1) * size, page * size) };
            },
        }));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/c.ts'], logger });
        assert.ok(seams);
        assert.ok(seams.text.includes('- late-direct Late integration fix — files: src/a.ts, src/c.ts'));
        assert.ok(seams.priorityFiles.has('src/c.ts'));
        assert.equal(github.calls.filter(call => call.route.includes('/compare/')).length, 3);
    });

    test('an epic commit comparison that does not account for every commit degrades to no lists', async () => {
        const many = Array.from({ length: 250 }, (_, i) => ({ sha: `c${i}`, commit: { message: 'm' }, parents: [{}] }));
        const github = fakeGitHub(epicHandlers({
            'GET /repos/{owner}/{repo}/pulls/{pull_number}': (p: Record<string, unknown>) => (p.pull_number === 900
                ? { base: { sha: 'epic-base' }, head: { sha: 'epic-head' } }
                : { merged: true, merge_commit_sha: `squash-${p.pull_number}`, head: { sha: `head-${p.pull_number}` } }),
            'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits': (p: Record<string, unknown>) => (p.pull_number === 900 ? many : []),
            'GET /repos/{owner}/{repo}/compare/{basehead}': (p: Record<string, unknown>) => ({
                total_commits: 400, commits: (p.page as number) === 1 ? many.slice(0, 100) : many.slice(100, 150),
            }),
        }));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts'], logger });
        assert.equal(seams, null);
        assert.ok(logs.some(log => log.level === 'warn' && /reviewing without them/.test(log.message)));
    });

    test('an issue PR past the 250-commit endpoint limit has all its commits counted as reviewed', async () => {
        const own = Array.from({ length: 260 }, (_, i) => ({ sha: `own-${i}`, commit: { message: 'm' }, parents: [{}] }));
        const github = fakeGitHub(epicHandlers({
            'GET /repos/{owner}/{repo}/pulls/{pull_number}': (p: Record<string, unknown>) => ({
                merged: true, merge_commit_sha: `merge-${p.pull_number}`, base: { sha: `base-${p.pull_number}` }, head: { sha: `head-${p.pull_number}` },
            }),
            'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits': (p: Record<string, unknown>) => (p.pull_number === 900
                ? [own[0], own[255], { sha: 'direct-1', commit: { message: 'Direct' }, parents: [{}] }]
                : p.pull_number === 101 ? own.slice(0, 250) : []),
            'GET /repos/{owner}/{repo}/compare/{basehead}': (p: Record<string, unknown>) => {
                assert.equal(p.basehead, 'base-101...head-101');
                const page = p.page as number;
                return { total_commits: own.length, commits: own.slice((page - 1) * 100, page * 100) };
            },
        }));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts'], logger });
        assert.ok(seams);
        assert.ok(seams.text.includes('- direct-1 Direct'));
        assert.ok(!seams.text.includes('own-255'));
        assert.ok(seams.text.includes('— 1:'));
    });

    test('a file touched only by the unreviewed commit past the display cap is a priority file and kept under a tight budget', async () => {
        // 31 unreviewed commits: the first 30 touch src/a.ts, the 31st alone touches src/integration.ts.
        const epicCommits = Array.from({ length: EPIC_UNREVIEWED_COMMITS_MAX + 1 }, (_, i) => ({ sha: `direct-${i}`, commit: { message: `direct ${i}` }, parents: [{}] }));
        const lastSha = `direct-${EPIC_UNREVIEWED_COMMITS_MAX}`;
        const github = fakeGitHub(epicHandlers({
            'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits': (p: Record<string, unknown>) => (p.pull_number === 900 ? epicCommits : []),
            'GET /repos/{owner}/{repo}/commits/{ref}': (p: Record<string, unknown>) => ({
                files: [{ filename: p.ref === lastSha ? 'src/integration.ts' : 'src/a.ts' }],
            }),
        }));
        const diffFiles = [file('src/small-a.ts', 5), file('src/small-b.ts', 6), file('src/integration.ts', 60), file('docs/guide.md', 3)];
        const seams = await collectEpicSeams(github, context, {
            repoOwner: 'o', repoName: 'r', changedFiles: [...diffFiles.map(f => f.filename), 'src/a.ts'], logger,
        });
        assert.ok(seams);
        // Display stays capped; the 31st commit is only counted.
        assert.ok(!seams.text.includes(lastSha));
        assert.ok(seams.text.includes('- …and 1 more unreviewed commits'));
        assert.ok(seams.text.includes(`— ${EPIC_UNREVIEWED_COMMITS_MAX + 1}:`));
        // Its file still keeps priority.
        assert.ok(seams.priorityFiles.has('src/integration.ts'));
        assert.ok(github.calls.some(call => call.route === 'GET /repos/{owner}/{repo}/commits/{ref}' && call.params.ref === lastSha));

        const prepared = preparePRDiff(diffFiles, 4_000_000);
        const fullPrompt = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prepared });
        const section = prepared.files.find(f => f.filename === 'src/integration.ts')!.section;
        const budget = fullPrompt.estimatedTokens - Math.ceil(section.length / 8);
        const plain = buildReviewPromptWithinBudget(options(), budget, '', { preparedDiff: prepared });
        assert.ok(plain.budgetOmittedFiles.includes('src/integration.ts'), 'without priority the integration change is dropped');
        const prioritised = buildReviewPromptWithinBudget(options(), budget, '', { preparedDiff: { ...prepared, priorityFiles: seams.priorityFiles } });
        assert.ok(!prioritised.budgetOmittedFiles.includes('src/integration.ts'), 'the 31st commit\'s file is retained');
        assert.ok(prioritised.budgetOmittedFiles.length > 0);
    });

    test('an unreviewed commit\'s files are read across every page, and a file only on the last page keeps priority', async () => {
        const pageSize = 100;
        const commitFiles = [...Array.from({ length: 2 * pageSize }, (_, i) => `src/gen/f${i}.ts`), 'src/late-page.ts'];
        const github = fakeGitHub(epicHandlers({
            'GET /repos/{owner}/{repo}/commits/{ref}': (p: Record<string, unknown>) => {
                const page = p.page as number;
                const size = p.per_page as number;
                assert.equal(size, pageSize);
                return { files: commitFiles.slice((page - 1) * size, page * size).map(filename => ({ filename })) };
            },
        }));
        const diffFiles = [file('src/small-a.ts', 5), file('src/small-b.ts', 6), file('src/late-page.ts', 60), file('docs/guide.md', 3)];
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: diffFiles.map(f => f.filename), logger });
        assert.ok(seams);
        assert.ok(seams.priorityFiles.has('src/late-page.ts'));
        assert.deepEqual(github.calls.filter(call => call.route === 'GET /repos/{owner}/{repo}/commits/{ref}').map(call => call.params.page), [1, 2, 3]);
        // The displayed count covers every page.
        assert.ok(seams.text.includes(`…and ${commitFiles.length - 20} more`));

        const prepared = preparePRDiff(diffFiles, 4_000_000);
        const fullPrompt = buildReviewPromptWithinBudget(options(), 1_000_000, '', { preparedDiff: prepared });
        const section = prepared.files.find(f => f.filename === 'src/late-page.ts')!.section;
        const budget = fullPrompt.estimatedTokens - Math.ceil(section.length / 8);
        const prioritised = buildReviewPromptWithinBudget(options(), budget, '', { preparedDiff: { ...prepared, priorityFiles: seams.priorityFiles } });
        assert.ok(!prioritised.budgetOmittedFiles.includes('src/late-page.ts'), 'the last-page file is retained');
        assert.ok(prioritised.budgetOmittedFiles.length > 0);
    });

    test('a commit past GitHub\'s file listing limit degrades to no lists', async () => {
        const github = fakeGitHub(epicHandlers({
            'GET /repos/{owner}/{repo}/commits/{ref}': (p: Record<string, unknown>) => ({
                files: Array.from({ length: p.per_page as number }, (_, i) => ({ filename: `f${p.page}-${i}.ts` })),
            }),
        }));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts'], logger });
        assert.equal(seams, null);
        assert.equal(github.calls.filter(call => call.route === 'GET /repos/{owner}/{repo}/commits/{ref}').length, COMMIT_FILES_ENDPOINT_MAX / 100);
        assert.ok(logs.some(log => log.level === 'warn' && /reviewing without them/.test(log.message)));
    });

    const author = (date: string) => ({ name: 'Dev', email: 'dev@example.com', date });
    const rebasedIssue = (rebasedMessageA: string) => epicHandlers({
        'GET /repos/{owner}/{repo}/pulls/{pull_number}': (p: Record<string, unknown>) => ({
            merged: true, merge_commit_sha: p.pull_number === 101 ? 'rebased-b' : `squash-${p.pull_number}`, head: { sha: `head-${p.pull_number}` },
        }),
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits': (p: Record<string, unknown>) => {
            if (p.pull_number === 101) {
                return [
                    { sha: 'orig-a', commit: { message: 'Add the parser', author: author('2026-12-01T10:00:00Z') }, parents: [{}] },
                    { sha: 'orig-b', commit: { message: 'Tests', author: author('2026-12-01T12:00:00Z') }, parents: [{}] },
                ];
            }
            if (p.pull_number === 900) {
                return [
                    { sha: 'rebased-a', commit: { message: rebasedMessageA, author: author('2026-12-01T10:00:00Z') }, parents: [{ sha: 'root' }] },
                    { sha: 'rebased-b', commit: { message: 'Tests', author: author('2026-12-01T12:00:00Z') }, parents: [{ sha: 'rebased-a' }] },
                    { sha: 'squash-102', commit: { message: 'b (#102)', author: author('2026-12-04T09:00:00Z') }, parents: [{}] },
                    { sha: 'direct-1', commit: { message: 'Resolve conflict', author: author('2026-12-04T10:00:00Z') }, parents: [{}] },
                ];
            }
            return [{ sha: `own-${p.pull_number}` }];
        },
    });

    test('the rewritten commits of a rebase-merged issue PR are not listed as unreviewed', async () => {
        const github = fakeGitHub(rebasedIssue('Add the parser'));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts', 'src/a.ts', 'src/c.ts'], logger });
        assert.ok(seams);
        assert.ok(seams.text.includes('- direct-1 Resolve conflict'));
        assert.ok(seams.text.includes('— 1:'));
        assert.ok(!seams.text.includes('rebased-a'));
        assert.deepEqual(github.calls.filter(call => call.route === 'GET /repos/{owner}/{repo}/commits/{ref}').map(call => call.params.ref), ['direct-1']);
    });

    test('a rebase-merged issue PR whose rewritten commits cannot be attributed degrades to no lists', async () => {
        const github = fakeGitHub(rebasedIssue('Add the parser (edited on merge)'));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts'], logger });
        assert.equal(seams, null);
        assert.ok(logs.some(log => log.level === 'warn' && /reviewing without them/.test(log.message)));
        assert.ok(!github.calls.some(call => call.route === 'GET /repos/{owner}/{repo}/commits/{ref}'));
    });

    const mergeHandlers = (compare: (p: Record<string, unknown>) => unknown) => epicHandlers({
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits': (p: Record<string, unknown>) => (p.pull_number === 900
            ? [
                { sha: 'squash-101', commit: { message: 'a (#101)' }, parents: [{ sha: 'root' }] },
                { sha: 'squash-102', commit: { message: 'b (#102)' }, parents: [{ sha: 'squash-101' }] },
                { sha: 'base-merge', commit: { message: "Merge branch 'main'" }, parents: [{ sha: 'squash-102' }, { sha: 'main-tip' }] },
            ]
            : [{ sha: `own-${p.pull_number}` }]),
        // Against the first parent the merge brings in main's changes and the resolved file.
        'GET /repos/{owner}/{repo}/commits/{ref}': (p: Record<string, unknown>) => {
            assert.equal(p.ref, 'base-merge');
            return { files: [{ filename: 'src/from-main.ts' }, { filename: 'src/a.ts' }, { filename: 'docs/main-only.md' }] };
        },
        'GET /repos/{owner}/{repo}/compare/{basehead}': compare,
    });

    test('a merge commit\'s resolved file, differing from both parents, is listed and keeps priority', async () => {
        // Against main the merge differs in the epic's own files, including the resolved src/a.ts (touched by one issue only).
        const github = fakeGitHub(mergeHandlers(p => {
            assert.equal(p.basehead, 'main-tip...base-merge');
            return { files: [{ filename: 'src/a.ts' }, { filename: 'src/b.ts' }, { filename: 'src/shared.ts' }] };
        }));
        const changedFiles = ['src/shared.ts', 'src/a.ts', 'src/b.ts', 'src/from-main.ts'];
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles, logger });
        assert.ok(seams);
        assert.ok(seams.text.includes("- base-merge Merge branch 'main' — merge commit; resolved files (differ from every parent): src/a.ts"));
        // src/from-main.ts matches main (the second parent), and src/b.ts matches the epic (the first parent): neither is the merge's.
        assert.deepEqual([...seams.priorityFiles].sort(), ['src/a.ts', 'src/shared.ts']);
    });

    test('a merge whose resolutions cannot be read is listed as such and the other lists stay', async () => {
        const github = fakeGitHub(mergeHandlers(() => ({ files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` })) })));
        const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts', 'src/a.ts'], logger });
        assert.ok(seams);
        assert.ok(seams.text.includes('- src/shared.ts — #1, #2'));
        assert.ok(seams.text.includes("- base-merge Merge branch 'main' — merge commit; the files it resolved could not be determined"));
        assert.ok(logs.some(log => log.level === 'warn' && /files an epic merge commit resolved/.test(log.message)));
    });

    test('unreviewed commit file lists and merge comparisons are read once per SHA across review cycles', async () => {
        const github = fakeGitHub(mergeHandlers(() => ({ files: [{ filename: 'src/a.ts' }] })));
        const params = { repoOwner: 'o', repoName: 'r', changedFiles: ['src/a.ts'], logger };
        const reads = () => github.calls.filter(call => call.route.includes('/commits/{ref}') || call.route.includes('/compare/')).length;
        await collectEpicSeams(github, context, params);
        const first = reads();
        assert.equal(first, 2);
        await collectEpicSeams(github, context, params);
        assert.equal(reads(), first);

        const direct = fakeGitHub(epicHandlers());
        const directParams = { repoOwner: 'o', repoName: 'r', changedFiles: ['src/a.ts'], logger };
        await collectEpicSeams(direct, context, directParams);
        await collectEpicSeams(direct, context, directParams);
        assert.deepEqual(direct.calls.filter(call => call.route === 'GET /repos/{owner}/{repo}/commits/{ref}').map(call => call.params.ref), ['direct-1']);
    });

    for (const [name, route] of [
        ['an issue PR\'s files', 'GET /repos/{owner}/{repo}/pulls/{pull_number}/files'],
        ['the epic commits', 'GET /repos/{owner}/{repo}/pulls/{pull_number}/commits'],
        ['an unreviewed commit', 'GET /repos/{owner}/{repo}/commits/{ref}'],
    ] as const) {
        test(`a failure to read ${name} degrades to no lists with a warning`, async () => {
            const github = fakeGitHub(epicHandlers({ [route]: () => { throw new Error('GitHub 502'); } }));
            const seams = await collectEpicSeams(github, context, { repoOwner: 'o', repoName: 'r', changedFiles: ['src/shared.ts'], logger });
            assert.equal(seams, null);
            assert.ok(logs.some(log => log.level === 'warn' && /reviewing without them/.test(log.message)));
        });
    }
});
