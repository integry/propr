import { after, test, describe } from 'node:test';
import assert from 'node:assert';

process.env.GH_APP_ID ||= '1';
process.env.GH_INSTALLATION_ID ||= '1';
process.env.GH_PRIVATE_KEY ||= '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n';

const { formatPRDiff, formatPRDiffWithMetadata, preparePRDiff } = await import('../src/jobs/prFileUtils.js');
const { diffRetentionOrder } = await import('../src/jobs/prDiffFormatting.js');
const { closeConnection } = await import('@propr/core');

after(async () => {
    await closeConnection();
});

function prFile(overrides: Partial<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
}> = {}) {
    return {
        filename: 'src/example.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n-old\n+new',
        ...overrides,
    };
}

describe('formatPRDiff', () => {
    test('prioritizes smaller source changes before large lockfiles and binary files', () => {
        const diff = formatPRDiff([
            prFile({
                filename: 'package-lock.json',
                additions: 5000,
                deletions: 5000,
                patch: `${'x'.repeat(600)}\n`,
            }),
            prFile({
                filename: 'assets/logo.png',
                additions: 0,
                deletions: 0,
                patch: undefined,
            }),
            prFile({
                filename: 'src/small.ts',
                additions: 1,
                deletions: 1,
                patch: '@@ -1 +1 @@\n-a\n+b',
            }),
            prFile({
                filename: 'src/medium.ts',
                additions: 2,
                deletions: 1,
                patch: '@@ -1,2 +1,2 @@\n-a\n-b\n+c\n+d',
            }),
        ], 700);

        const smallIndex = diff.indexOf('## src/small.ts');
        const mediumIndex = diff.indexOf('## src/medium.ts');
        const lockIndex = diff.indexOf('## package-lock.json');
        const binaryIndex = diff.indexOf('## assets/logo.png');

        assert.ok(smallIndex > -1, 'small source file should be included');
        assert.ok(mediumIndex > -1, 'medium source file should be included');
        assert.ok(lockIndex === -1 || lockIndex > mediumIndex, 'lockfile should not come before source changes');
        assert.ok(binaryIndex === -1 || binaryIndex > mediumIndex, 'binary file should not come before source changes');
    });

    test('continues packing smaller files after an oversized file does not fit', () => {
        const diff = formatPRDiff([
            prFile({
                filename: 'package-lock.json',
                additions: 1000,
                deletions: 1000,
                patch: `${'x'.repeat(1000)}\n`,
            }),
            prFile({
                filename: 'src/a.ts',
                additions: 1,
                deletions: 0,
                patch: '@@ -1 +1 @@\n+a',
            }),
            prFile({
                filename: 'src/b.ts',
                additions: 1,
                deletions: 0,
                patch: '@@ -1 +1 @@\n+b',
            }),
        ], 260);

        assert.ok(diff.includes('## src/a.ts'), 'should include first small source file');
        assert.ok(diff.includes('## src/b.ts'), 'should include second small source file');
        assert.ok(!diff.includes('## package-lock.json'), 'should omit oversized lockfile');
        assert.ok(diff.includes('1 file was omitted'), 'should report omitted files');
        assert.ok(diff.includes('**Files omitted from review diff:**'), 'should include omitted file list for the prompt');
        assert.ok(diff.includes('- package-lock.json'), 'should identify omitted lockfile');
        assert.ok(diff.includes('Did not fit the review context budget (1):'));
        assert.ok(diff.includes('Large, binary, generated, and lockfile changes are deprioritized'));
    });

    test('treats a missing non-binary patch as omitted review coverage', () => {
        const result = formatPRDiffWithMetadata([
            prFile({
                filename: 'src/large-change.ts',
                additions: 2000,
                deletions: 1500,
                patch: undefined,
            }),
        ]);

        assert.deepStrictEqual(result.omittedFiles, ['src/large-change.ts']);
        assert.ok(!result.diff.includes('## src/large-change.ts'));
        assert.ok(result.diff.includes('Review diff is partial'));
        assert.ok(result.diff.includes('- src/large-change.ts'));
        assert.ok(result.diff.includes('GitHub supplied no patch content; a larger review budget cannot recover these (1):'));
        assert.ok(!result.diff.includes('Did not fit the review context budget'));
    });

    test('does not treat a recognized binary file as missing text coverage', () => {
        const result = formatPRDiffWithMetadata([
            prFile({
                filename: 'assets/logo.png',
                additions: 0,
                deletions: 0,
                patch: undefined,
            }),
        ]);

        assert.deepStrictEqual(result.omittedFiles, []);
        assert.ok(result.diff.includes('## assets/logo.png'));
        assert.ok(result.diff.includes('(binary or too large to display)'));
    });

    test('does not mark a metadata-only text-file change as missing coverage', () => {
        const result = formatPRDiffWithMetadata([
            prFile({
                filename: 'src/renamed.ts',
                status: 'renamed',
                additions: 0,
                deletions: 0,
                patch: undefined,
            }),
        ]);

        assert.deepStrictEqual(result.omittedFiles, []);
        assert.ok(result.diff.includes('## src/renamed.ts'));
    });

    test('returns omitted file metadata for the review result comment', () => {
        const result = formatPRDiffWithMetadata([
            prFile({
                filename: 'src/included.ts',
                additions: 1,
                deletions: 0,
                patch: '@@ -1 +1 @@\n+a',
            }),
            prFile({
                filename: 'package-lock.json',
                additions: 1000,
                deletions: 1000,
                patch: `${'x'.repeat(1000)}\n`,
            }),
        ], 220);

        assert.ok(result.diff.includes('## src/included.ts'), 'should include source diff');
        assert.deepStrictEqual(result.omittedFiles, ['package-lock.json']);
    });

    test('keeps every runtime source file before any test or fixture file of equal size', () => {
        const patch = '@@ -1 +1 @@\n-a\n+b';
        const source = ['src/plugins/pluginCatalog.ts', 'src/webhook/slashCommandParser.ts', 'packages/core/src/zeta.ts'];
        const tests = ['test/alpha.test.ts', 'src/__tests__/beta.ts', 'test/fixtures/a.json', 'src/__snapshots__/c.js', 'src/gamma.spec.ts'];
        // Every path is padded to the same length, so every section has the same size.
        const pad = (name: string) => `${'p'.repeat(48 - name.length)}/${name}`;
        const files = [...tests, ...source].map(name => prFile({ filename: pad(name), patch }));
        const sectionSize = preparePRDiff(files, Number.POSITIVE_INFINITY).files[0].section.length;
        const result = formatPRDiffWithMetadata(files, sectionSize * source.length);

        assert.deepStrictEqual(result.omittedFiles.sort(), tests.map(pad).sort(), 'only tests and fixtures are omitted');
        for (const name of source) assert.ok(result.diff.includes(`## ${pad(name)} (`), name);
        assert.ok(result.diff.includes('Did not fit the review context budget'));
    });

    test('ranks tests after runtime source and before docs, generated, lockfile and binary files', () => {
        const prepared = preparePRDiff([
            prFile({ filename: 'assets/logo.png', patch: undefined, additions: 0 }),
            prFile({ filename: 'package-lock.json' }),
            prFile({ filename: 'dist/bundle.js' }),
            prFile({ filename: 'src/__snapshots__/view.test.ts.snap' }),
            prFile({ filename: 'README.md' }),
            prFile({ filename: 'test/fixtures/payload.json' }),
            prFile({ filename: 'test/runner.test.ts' }),
            prFile({ filename: 'src/runner.ts', patch: `@@ -1 +1 @@\n+${'x'.repeat(500)}` }),
        ], Number.POSITIVE_INFINITY);

        assert.deepStrictEqual(prepared.files.map(file => file.filename), [
            'src/runner.ts',
            'test/runner.test.ts',
            'test/fixtures/payload.json',
            'README.md',
            'dist/bundle.js',
            'src/__snapshots__/view.test.ts.snap',
            'package-lock.json',
            'assets/logo.png',
        ]);
    });

    test('keeps files changed since the previous review ahead of the rest of their tier', () => {
        const small = '@@ -1 +1 @@\n+a';
        const large = `@@ -1 +1 @@\n+${'x'.repeat(200)}`;
        const files = [
            prFile({ filename: 'src/old.ts', patch: small }),
            prFile({ filename: 'src/recent.ts', patch: large }),
            prFile({ filename: 'src/seam.ts', patch: large }),
            prFile({ filename: 'test/recent.test.ts', patch: small }),
        ];
        const recentFiles = new Set(['src/recent.ts', 'test/recent.test.ts']);
        const prepared = preparePRDiff(files, Number.POSITIVE_INFINITY, new Set(['src/seam.ts']), recentFiles);

        // The diff text keeps the size order; only the retention order changes.
        assert.deepStrictEqual(prepared.files.map(file => file.filename), ['src/old.ts', 'src/seam.ts', 'src/recent.ts', 'test/recent.test.ts']);
        assert.deepStrictEqual(diffRetentionOrder(prepared).map(file => file.filename),
            ['src/seam.ts', 'src/recent.ts', 'src/old.ts', 'test/recent.test.ts'], 'seam priority first, then recency, within the tier');

        // Under the I/O guard, the recently changed source file wins over a smaller unchanged one.
        const sizes = new Map(prepared.files.map(file => [file.filename, file.section.length]));
        const guarded = preparePRDiff(files, sizes.get('src/recent.ts')!, undefined, recentFiles);
        assert.deepStrictEqual(guarded.files.map(file => file.filename), ['src/recent.ts']);
        assert.ok(guarded.ioGuardOmittedFiles.includes('src/old.ts'));
    });
});
