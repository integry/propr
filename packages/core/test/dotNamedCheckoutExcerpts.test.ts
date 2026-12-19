import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DOT_NAMED_CHECKOUT_MAX_PATHS, makeDotCheckoutTar } from '../src/agents/dot/dotCheckoutArchive.js';
import { DOT_CHECKOUT_TEXT_LIMITS, readDotCheckoutTextFile, readDotNamedCheckoutExcerpts } from '../src/agents/dot/dotCheckoutText.js';

function checkout(t: TestContext, format = 'sha1') {
    const worktree = mkdtempSync(join(tmpdir(), 'dot-named-checkout-'));
    t.after(() => rmSync(worktree, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', [
        '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
    ], { cwd: worktree, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' } }).trim();
    const write = (path: string, value: string | Buffer) => writeFileSync(join(worktree, path), value);
    const commit = () => { git('add', '.'); git('commit', '-qm', 'Synthetic fixture'); return git('rev-parse', 'HEAD'); };
    git('init', '-q', `--object-format=${format}`);
    mkdirSync(join(worktree, 'src'));
    return { worktree, write, commit, git };
}

test('reads only nominated exact commit paths, with no directory or pattern enumeration', async t => {
    const { worktree, write, commit, git } = checkout(t);
    write('src/first.ts', 'first pinned\n');
    write('src/second.ts', 'second pinned\n');
    write('src/unselected.ts', 'unselected text\n');
    const sha = commit();
    write('untracked.ts', 'untracked text\n');
    write('src/first.ts', 'worktree edit\n');
    const selected = ['src/second.ts', 'src/first.ts', 'src/second.ts', 'src', 'src/*.ts', ':(glob)**', '../src/first.ts', 'untracked.ts'];
    const read = () => readDotNamedCheckoutExcerpts(worktree, sha, AbortSignal.timeout(10_000), selected);
    assert.deepEqual(await read(), { baseSha: sha, files: [
        { path: 'src/second.ts', text: 'second pinned\n', truncated: false },
        { path: 'src/first.ts', text: 'first pinned\n', truncated: false },
    ] });
    const newSha = commit();
    assert.notEqual(newSha, sha);
    assert.deepEqual((await read()).files.map(file => file.text), ['second pinned\n', 'first pinned\n']);
    git('replace', sha, newSha);
    assert.deepEqual((await read()).files.map(file => file.text), ['second pinned\n', 'first pinned\n']);
});

test('excludes credential paths, other non-text or oversize blobs, and malformed names', async t => {
    const { worktree, write, commit } = checkout(t);
    const max = DOT_CHECKOUT_TEXT_LIMITS.defaultSlice;
    const prefix = 'x'.repeat(max - 1);
    write('src/kept.txt', prefix + '🪐 remaining');
    write('src/opaque.txt', prefix + '-----BEGIN PRIVATE KEY-----'); // Recognized shape, no secret material.
    write('auth.json', 'ignored credentials location\n');
    write('.env', 'FIXTURE_ONLY=1\n');
    write('src/large.txt', 'x'.repeat(DOT_CHECKOUT_TEXT_LIMITS.maxFileBytes + 1));
    write('src/binary.txt', Buffer.from([0, 0xff, 1]));
    symlinkSync('kept.txt', join(worktree, 'src/link.txt'));
    const sha = commit();
    const picks = ['src/opaque.txt', 'src/large.txt', 'src/binary.txt', 'auth.json', '.env', 'src/link.txt', 'src/kept.txt', 'src//kept.txt'];
    assert.deepEqual(await readDotNamedCheckoutExcerpts(worktree, sha, AbortSignal.timeout(10_000), picks), {
        baseSha: sha, files: [{ path: 'src/kept.txt', text: prefix, truncated: true }],
    });
    // The existing execute text/archive surface still refuses the entire
    // checkout when its export policy fails. This helper is not a fallback.
    await assert.rejects(makeDotCheckoutTar(worktree, sha, AbortSignal.timeout(10_000)));
    await assert.rejects(readDotCheckoutTextFile(worktree, sha, AbortSignal.timeout(10_000), { path: 'src/kept.txt' }));
});

test('rejects invalid pins and excessive requests and honors pre-cancellation', async t => {
    const { worktree, write, commit } = checkout(t);
    write('file.txt', 'benign fixture\n');
    const sha = commit();
    await assert.rejects(readDotNamedCheckoutExcerpts(worktree, 'HEAD', AbortSignal.timeout(10_000), ['file.txt']),
        /Invalid named checkout selection/);
    await assert.rejects(readDotNamedCheckoutExcerpts(worktree, sha, AbortSignal.timeout(10_000), ['x'.repeat(257)]),
        /Invalid named checkout selection/);
    await assert.rejects(readDotNamedCheckoutExcerpts(worktree, sha, AbortSignal.timeout(10_000),
        Array.from({ length: DOT_NAMED_CHECKOUT_MAX_PATHS + 1 }, () => 'file.txt')), /Invalid named checkout selection/);
    const cancel = new AbortController();
    cancel.abort(new Error('Fixture cancelled'));
    await assert.rejects(readDotNamedCheckoutExcerpts(worktree, sha, cancel.signal, ['file.txt']), /Fixture cancelled/);
});

test('requires a canonical full commit in the selected checkout, not a tree or hex-looking ref', async t => {
    for (const [objectFormat, wrongWidth] of [['sha1', 64], ['sha256', 40]] as const) {
        const { worktree, write, commit, git } = checkout(t, objectFormat);
        write('src/fixture.txt', 'local fixture\n');
        const sha = commit();
        const read = (pin: string, root = worktree) => readDotNamedCheckoutExcerpts(root, pin, AbortSignal.timeout(10_000), ['src/fixture.txt']);
        assert.deepEqual((await read(sha)).files, [{ path: 'src/fixture.txt', text: 'local fixture\n', truncated: false }]);
        await assert.rejects(read(git('rev-parse', 'HEAD^{tree}')), /requires an exact commit/);
        await assert.rejects(read(sha, join(worktree, 'src')), /at the repository root/);

        const wrongWidthRef = 'a'.repeat(wrongWidth);
        git('branch', wrongWidthRef, sha);
        assert.equal(git('rev-parse', '--verify', wrongWidthRef), sha);
        await assert.rejects(read(wrongWidthRef), /requires a full commit ID/);

        const differentCanonicalId = 'c'.repeat(sha.length);
        git('branch', differentCanonicalId, sha);
        assert.equal(git('rev-parse', '--verify', `refs/heads/${differentCanonicalId}`), sha);
        await assert.rejects(read(differentCanonicalId), /requires an exact commit/);
    }
});
