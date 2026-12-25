import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pino } from 'pino';
import { simpleGit } from 'simple-git';
import logger from '../src/utils/logger.js';
import { getResolvedPaths, parseFileReferences } from '../src/services/relevance/fileReferenceParser.js';
import { listTrackedFiles, scorePaths } from '../src/services/relevance/pathScorer.js';
import { filterProcessableGitFiles, scanGitFiles } from '../src/services/relevance/summaryFileFilter.js';
import { parseBatchResponse } from '../src/services/relevance/summaryMinerBatchHelpers.js';
import { resolveExpectedSummaryPath } from '../src/services/relevance/summaryMinerDirectoryHelpers.js';

// These are ordinary valid Git filenames on POSIX. Some are invalid Windows
// filesystem names; keep the local Git fixtures portable to Windows CI.
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX Git filenames' : false };
const unusualPaths = [
  'docs/résumé.md', 'docs/日本語.md', 'docs/release notes.md', 'docs/quote"file.md',
  "docs/single'quote.md", 'docs/back\\slash.md', 'docs/back/slash.md',
  'docs/tab\tfile.md', 'docs/line\nbreak.md', 'docs/trailing.md ', 'docs/trailing.md', '  ',
];
const literalPaths = [
  'app/users/[id]/page.tsx', 'app/(shop)/cart/page.tsx', 'src/c++/x.ts', ...unusualPaths,
  'docs/plain.md', 'app/users/page.tsx', 'docs/release.md', 'src/c.ts', 'other/plain.md',
  'pkg/nested/unique.ts', 'another/Case.ts', 'another2/case.ts', 'README', 'example.com',
  'node_modules/fixture.js', 'docs/comma,@literal.md',
];
const log = pino({ level: 'silent' });

async function repository(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'propr-literal-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = simpleGit(root);
  await git.init();
  await git.addConfig('user.name', 'ProPR Test');
  await git.addConfig('user.email', 'test@propr.dev');
  await git.addConfig('core.quotePath', 'true');
  for (const file of literalPaths) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), `Content specific to ${JSON.stringify(file)}\n`);
  }
  await git.add('.');
  await git.commit('fixture paths');
  return { root, git };
}

const sorted = (paths: readonly string[]) => [...paths].sort();

test('index scanner and tracked path listing preserve exact NUL-delimited names and blob associations', posixOnly, async t => {
  const { root, git } = await repository(t);
  const head = await git.revparse(['HEAD']);
  for (const quotePath of ['true', 'false']) {
    await git.addConfig('core.quotePath', quotePath);
    const scanned = await scanGitFiles(root, log, { throwOnError: true });
    assert.deepEqual(sorted(scanned.map(file => file.path)), sorted(literalPaths));
    for (const file of scanned) assert.equal(file.blobHash, (await git.raw(['hash-object', '--', file.path])).trim(), file.path);
    assert.deepEqual(sorted(filterProcessableGitFiles(root, scanned).map(file => file.path)), sorted(literalPaths.filter(file => !file.startsWith('node_modules/'))));
    assert.deepEqual(sorted(await listTrackedFiles(root)), sorted(literalPaths));
    assert.deepEqual(sorted(await listTrackedFiles(root, head)), sorted(literalPaths));
    const scored = await scorePaths(root, ['résumé', '日本語']);
    assert.deepEqual(sorted(scored.map(file => file.path)), sorted(['docs/résumé.md', 'docs/日本語.md']));
  }
  await writeFile(path.join(root, 'staged only.md'), 'new\n');
  await git.add('staged only.md');
  assert.ok((await listTrackedFiles(root)).includes('staged only.md'));
  assert.ok(!(await listTrackedFiles(root, head)).includes('staged only.md'));
});

test('literal special-character file mentions select the full intended paths, not shortened decoys', posixOnly, async t => {
  const { root } = await repository(t);
  const files = ['app/users/[id]/page.tsx', 'docs/résumé.md', 'docs/release notes.md', 'src/c++/x.ts', 'app/(shop)/cart/page.tsx', 'docs/日本語.md', 'docs/plain.md', 'docs/back\\slash.md', 'docs/quote"file.md'];
  const mentions = files.map(file => `@${file}`);
  const result = await parseFileReferences(`Update ${mentions.join(' ')} now`, root);
  assert.deepEqual(result.references.map(ref => ref.original), mentions);
  assert.deepEqual(getResolvedPaths(result), files);
  assert.equal(result.cleanedPrompt, 'Update now');
});

test('quoted references preserve spaces, quotes, backslashes, tabs, newlines and whitespace-only names', posixOnly, async t => {
  const { root } = await repository(t);
  const pairs = [
    ['@"docs/release notes.md"', 'docs/release notes.md'],
    ['@\'docs/quote"file.md\'', 'docs/quote"file.md'],
    [`@${JSON.stringify('docs/quote"file.md')}`, 'docs/quote"file.md'],
    [`@${JSON.stringify('docs/back\\slash.md')}`, 'docs/back\\slash.md'],
    ['@"docs/single\'quote.md"', "docs/single'quote.md"],
    ['@"docs/tab\tfile.md"', 'docs/tab\tfile.md'],
    ['@"docs/line\nbreak.md"', 'docs/line\nbreak.md'],
    ['@"docs/trailing.md "', 'docs/trailing.md '],
    ['@"  "', '  '],
  ] as const;
  const result = await parseFileReferences(`Read ${pairs.map(([mention]) => mention).join(' ')} please`, root);
  assert.deepEqual(result.references.map(ref => [ref.original, ref.resolvedPath]), pairs);
  assert.equal(result.cleanedPrompt, 'Read please');
});

test('invalid continuations, wrong directories, and ambiguous references never resolve a shortened or unrelated file', posixOnly, async t => {
  const { root } = await repository(t);
  const mentions = [
    '@docs/plain.md[old]', '@docs/plain.md]', '@docs/plain.md)', '@docs/plain.md"', '@src/c.ts++/x.ts', '@docs/résumé.md-extra', '@docs/plain.md/child',
    '@app/users/[missing]/page.tsx', '@wrong/unique.ts', '@plain.md', '@CASE.TS',
    '@"docs/missing name.md"', '@"docs/plain.md"oops', '@docs/not-found.md',
  ];
  const result = await parseFileReferences(mentions.join(' '), root);
  assert.deepEqual(result.references.map(ref => ref.original), mentions);
  assert.ok(result.references.every(ref => ref.resolved === false && ref.resolvedPath === null));
  assert.deepEqual(getResolvedPaths(result), []);
  assert.deepEqual(getResolvedPaths(await parseFileReferences('@docs/release notez.md', root)), []);
  const malformedQuote = await parseFileReferences('@"missing @docs/plain.md', root);
  assert.deepEqual(getResolvedPaths(malformedQuote), []);
  assert.equal(malformedQuote.references[0]?.resolved, false);
});

test('unique short references, exact case, ordinary mentions, emails and prose punctuation behave correctly', posixOnly, async t => {
  const { root } = await repository(t);
  const result = await parseFileReferences('Hi @somebody, @someone. email local@example.com; see (@docs/plain.md), @unique.ts,@nested/unique.ts, @DOCS/RÉSUMÉ.MD and @Case.ts. Also @./README please.', root);
  assert.deepEqual(result.references.map(ref => ref.original), ['@docs/plain.md', '@unique.ts', '@nested/unique.ts', '@DOCS/RÉSUMÉ.MD', '@Case.ts', '@./README']);
  assert.deepEqual(getResolvedPaths(result), ['docs/plain.md', 'pkg/nested/unique.ts', 'pkg/nested/unique.ts', 'docs/résumé.md', 'another/Case.ts', 'README']);
  assert.match(result.cleanedPrompt, /@somebody/);
  assert.match(result.cleanedPrompt, /@someone\./);
  assert.match(result.cleanedPrompt, /local@example\.com/);
});

test('unknown-first comma-separated mentions do not swallow the next file and literal comma-at names still win', posixOnly, async t => {
  const { root } = await repository(t);
  const result = await parseFileReferences('@unknown.ts,@docs/plain.md @someone,@unique.ts @missing;@./README @docs/comma,@literal.md', root);
  assert.deepEqual(result.references.map(ref => [ref.original, ref.resolvedPath]), [
    ['@unknown.ts', null], ['@docs/plain.md', 'docs/plain.md'], ['@unique.ts', 'pkg/nested/unique.ts'],
    ['@./README', 'README'], ['@docs/comma,@literal.md', 'docs/comma,@literal.md'],
  ]);
  assert.match(result.cleanedPrompt, /@someone/);
  assert.match(result.cleanedPrompt, /@missing/);
});

test('an unclosed quote leaves prose intact, does not resolve nested mentions and does not log the remaining prompt', posixOnly, async t => {
  const { root } = await repository(t);
  const logged: Record<string, unknown>[] = [];
  t.mock.method(logger, 'info', (data: Record<string, unknown>) => { logged.push(data); });
  const malformed = '@"missing @docs/plain.md ' + 'trailing prose fixture '.repeat(30);
  const prompt = `Please read ${malformed}`;
  const result = await parseFileReferences(prompt, root);
  assert.deepEqual(result.references, [{ original: malformed, resolved: false, resolvedPath: null }]);
  assert.equal(result.cleanedPrompt, prompt.trim());
  assert.deepEqual(getResolvedPaths(result), []);
  assert.deepEqual(logged.at(-1)?.unresolved, ['@<unclosed quoted reference>']);
  assert.equal(logged.at(-1)?.unresolvedCount, 1);
  assert.ok(!JSON.stringify(logged).includes('trailing prose fixture'));
});

test('model summary path responses prefer actual literal expected names over conflicting normalization', () => {
  const expected = ['docs/back\\slash.md', 'docs/back/slash.md', 'docs/trailing.md ', 'docs/trailing.md', ...unusualPaths.filter(file => !file.includes('back') && !file.includes('trailing'))];
  const summaries = expected.map((file, index) => ({ path: file, summary: `Fixture summary ${index}` }));
  assert.deepEqual(parseBatchResponse(JSON.stringify({ summaries }), expected), summaries);
  assert.equal(resolveExpectedSummaryPath('/workspace/docs/back/slash.md', expected), null, 'ambiguous normalized fallback must not identify a different file');
  assert.equal(resolveExpectedSummaryPath('/workspace/docs/plain.md', ['docs/plain.md']), 'docs/plain.md');
});
