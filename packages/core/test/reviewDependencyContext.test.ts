import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildReviewDigest } from '../src/workflow/reviewDigest.js';
import { collectReviewDigest, collectReviewDigestChanges } from '../src/workflow/reviewDigestCollect.js';
import { enrichReviewDependencyChanges } from '../src/workflow/reviewDependencyContext.js';
import { manifestDependencyAdditions } from '../src/workflow/reviewManifestDependencies.js';
import { findAddedDependencies } from '../src/workflow/reviewDependencies.js';
import { renderReviewDigest, summarizeReviewDigest } from '../src/workflow/reviewDigestMarkdown.js';
import { getCommitChanges, getWorktreeChanges, type FileChange } from '../src/services/worktreeMonitorService.js';

async function repository(run: (fixture: { directory: string; git: (...args: string[]) => string; write: (file: string, value: string) => Promise<void> }) => Promise<void>) {
    const directory = await mkdtemp(path.join(tmpdir(), 'propr-dependency-context-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: directory, encoding: 'utf8' }).trim();
    const write = async (file: string, value: string) => {
        const filename = path.join(directory, file);
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(filename, value);
    };
    try { git('init', '-q'); git('config', 'diff.renames', 'true'); git('config', 'core.abbrev', '7'); await run({ directory, git, write }); }
    finally { await rm(directory, { recursive: true, force: true }); }
}

function middle(prefix: string, after: boolean): Array<[string, string]> {
    const fillers: Array<[string, string]> = Array.from({ length: 20 }, (_, i) => [`${prefix}_filler_${String(i).padStart(2, '0')}`, '1.0']);
    const changes: Array<[string, string]> = after
        ? [[`${prefix}_new`, '1.0'], [`${prefix}_bump`, '2.0']]
        : [[`${prefix}_remove`, '1.0'], [`${prefix}_bump`, '1.0'], [`${prefix}_moved`, '1.0']];
    return [...fillers.slice(0, 10), ...changes, ...fillers.slice(10)];
}
const pyproject = (after: boolean) => [
    '[project]', 'name = "fixture"', 'dependencies = [',
    ...middle('py', after).map(([name, version], i) => i === 1 ? `  '${name}[extras]>=${version}',` : `  "${name}>=${version}",`),
    ']', '[project.optional-dependencies]', `dev = ["pytest>=8"${after ? ', "py-moved>=2.0"' : ''}]`,
    '[tool.unrelated]', `setting = "${after ? 'fixture-private-value-after' : 'fixture-private-value-before'}"`, '',
].join('\n');
const cargo = (after: boolean) => [
    '[package]', 'name = "fixture"', `version = "${after ? '2.0.0' : '1.0.0'}"`, '[dependencies]',
    ...middle('rust', after).map(([name, version]) => `${name} = "${version}"`),
    '[target.\'cfg(unix)\'.dev-dependencies]', 'existing = "1"', ...(after ? ['rust_moved = "2.0"'] : []),
    '[package.metadata]', `not_a_dependency = "${after ? '2.0' : '1.0'}"`, '',
].join('\n');
const pipfile = (after: boolean) => [
    '[packages]', ...middle('pip', after).map(([name, version]) => `${name} = "==${version}"`),
    '[dev-packages]', 'pytest = "==8"', ...(after ? ['"pip-moved" = "==2.0"'] : []),
    '[requires]', `python_version = "${after ? '3.13' : '3.12'}"`, '',
].join('\n');
const pubspec = (after: boolean) => [
    'name: fixture', 'dependencies:', '  flutter:', '    sdk: flutter',
    ...middle('dart', after).map(([name, version]) => `  ${name}: ^${version}`),
    'dev_dependencies:', '  test: ^1.0', ...(after ? ['  dart_moved: ^2.0'] : []),
    'flutter:', `  uses-material-design: ${after ? 'true' : 'false'}`, '',
].join('\n');
const manifests = [
    ['Cargo.toml', cargo, 'rust_new'], ['Pipfile', pipfile, 'pip_new'],
    ['pubspec.yaml', pubspec, 'dart_new'], ['pyproject.toml', pyproject, 'py_new'],
] as const;
const expected = manifests.map(([manifest, , name]) => ({ name, manifest }));
const withoutIndex = (changes: FileChange[]) => changes.map(change => ({ ...change, diff: change.diff.replace(/^index [^\n]+$/gm, 'index <identity>') }));

test('long manifest additions use exact context for unstaged, staged, and committed runs without expanding the ordinary diff', async () => {
    await repository(async ({ directory, git, write }) => {
        for (const [file, contents] of manifests) await write(file, contents(false));
        await write('src/index.ts', 'export const original = 1;\n');
        git('add', '.'); git('commit', '-qm', 'base');
        const base = git('rev-parse', 'HEAD');
        for (const [file, contents] of manifests) await write(file, contents(true));
        await write('src/index.ts', 'export const original = 2;\n');
        const raw = await getWorktreeChanges(directory, base);
        // Ordinary hunks do not include these opening dependency sections; the
        // previous per-hunk reader missed each middle-of-list addition.
        for (const [manifest, , name] of manifests) {
            const change = raw.find(file => file.path === manifest)!;
            assert.ok(change.diff.includes(name), manifest);
            assert.ok(!findAddedDependencies(change).includes(name), `${manifest} ordinary hunk lacks dependency context`);
        }
        const exactRaw = await getWorktreeChanges(directory, base, undefined, { fullIndex: true });
        assert.deepEqual(withoutIndex(exactRaw), withoutIndex(raw), 'digest-only blob identity does not expand hunk context or change counts/status');
        assert.match(raw[0].diff, /^index [0-9a-f]{7}\.\.[0-9a-f]{7} /m);
        assert.match(exactRaw[0].diff, /^index [0-9a-f]{40}\.\.[0-9a-f]{40} /m);
        const enriched = await collectReviewDigestChanges({ worktreePath: directory, comparisonRef: base });
        assert.deepEqual(enriched.map(({ dependencyScan: _scan, ...change }) => change), exactRaw, 'digest patch itself remains unchanged');
        const initial = buildReviewDigest(enriched, undefined)!;
        assert.deepEqual(initial.newDependencies, { count: 4, entries: expected });
        assert.equal(initial.size.files, 5);
        assert.ok(!JSON.stringify(initial).includes('fixture-private-value'));
        assert.ok(!renderReviewDigest(initial).includes('fixture-private-value'));
        assert.ok(!summarizeReviewDigest(initial).includes('incomplete'));

        git('add', '.');
        assert.deepEqual(await collectReviewDigest({ worktreePath: directory, comparisonRef: base }), initial);
        git('commit', '-qm', 'changed manifests');
        const commit = git('rev-parse', 'HEAD');
        assert.deepEqual(withoutIndex(await getCommitChanges(directory, commit, { fullIndex: true })), withoutIndex(await getCommitChanges(directory, commit)));
        assert.deepEqual(await collectReviewDigest({ worktreePath: directory, comparisonRef: base }), initial);
        assert.deepEqual(await collectReviewDigest({ worktreePath: directory, commitHash: commit }), initial);
        // A follow-up reads the exact committed patch, not later working bytes.
        await write('Cargo.toml', cargo(true).replace('rust_new', 'not_in_commit'));
        assert.deepEqual(await collectReviewDigest({ worktreePath: directory, commitHash: commit }), initial);
    });
});

test('added/removed manifests, short sections, and same-kind renames preserve actual name semantics', async () => {
    await repository(async ({ directory, git, write }) => {
        await write('Cargo.toml', cargo(false));
        await write('removed/Pipfile', '[packages]\nold = "*"\n');
        await write('requirements.txt', 'old>=1\n');
        git('add', '.'); git('commit', '-qm', 'base');
        const base = git('rev-parse', 'HEAD');
        await mkdir(path.join(directory, 'nested'));
        git('mv', 'Cargo.toml', 'nested/Cargo.toml');
        // A modified rename counts only the genuine new key, not all of its
        // pre-existing dependencies or the moved key.
        await write('nested/Cargo.toml', cargo(true));
        git('rm', 'removed/Pipfile');
        await write('new/pubspec.yaml', 'name: fixture\ndependencies:\n  short_new: ^1.0\n');
        await write('requirements.txt', 'old>=2\nlegacy_new>=1\n');
        git('add', '.'); git('commit', '-qm', 'rename and add');
        const commit = git('rev-parse', 'HEAD');
        const fromBase = await collectReviewDigest({ worktreePath: directory, comparisonRef: base });
        const fromCommit = await collectReviewDigest({ worktreePath: directory, commitHash: commit });
        assert.deepEqual(fromBase, fromCommit);
        assert.deepEqual(fromCommit!.newDependencies, { count: 3, entries: [
            { manifest: 'nested/Cargo.toml', name: 'rust_new' },
            { manifest: 'new/pubspec.yaml', name: 'short_new' },
            { manifest: 'requirements.txt', name: 'legacy_new' },
        ] });
        assert.equal(fromCommit!.tiers.high.files.find(file => file.path === 'nested/Cargo.toml')?.status, 'renamed');
        await mkdir(path.join(directory, 'moved'));
        git('mv', 'nested/Cargo.toml', 'moved/Cargo.toml');
        git('commit', '-qm', 'pure rename');
        const pure = await collectReviewDigest({ worktreePath: directory, commitHash: git('rev-parse', 'HEAD') });
        assert.deepEqual(pure!.newDependencies, { count: 0, entries: [] });
    });
});

test('manifest context unavailable, changed since the diff, or budget-limited is visibly incomplete', async () => {
    await repository(async ({ directory, git, write }) => {
        await write('Cargo.toml', cargo(false));
        await write('Pipfile', pipfile(false));
        git('add', '.'); git('commit', '-qm', 'base');
        const base = git('rev-parse', 'HEAD');
        await write('Cargo.toml', cargo(true));
        await write('Pipfile', pipfile(true));
        const source = { worktreePath: directory, comparisonRef: base };
        const raw = await getWorktreeChanges(directory, base, undefined, { fullIndex: true });
        const noContext = buildReviewDigest(raw, undefined)!;
        const abbreviated = await getWorktreeChanges(directory, base);
        assert.deepEqual(buildReviewDigest(await enrichReviewDependencyChanges(abbreviated, source), undefined)!.newDependencies, { count: 0, entries: [], incomplete: true });
        assert.deepEqual(noContext.newDependencies, { count: 0, entries: [], incomplete: true });
        const limited = buildReviewDigest(await enrichReviewDependencyChanges(raw, source, { maxManifests: 1 }), undefined)!;
        assert.equal(limited.newDependencies.count, 1);
        assert.equal(limited.newDependencies.incomplete, true);
        const byteLimited = buildReviewDigest(await enrichReviewDependencyChanges(raw, source, { maxFileBytes: 64 }), undefined)!;
        assert.deepEqual(byteLimited.newDependencies, noContext.newDependencies);
        assert.equal(byteLimited.size.files, 2);
        assert.match(renderReviewDigest(byteLimited), /New dependency coverage incomplete/);
        assert.match(summarizeReviewDigest(byteLimited), /new dependency coverage incomplete/);
        const missing = buildReviewDigest(await enrichReviewDependencyChanges(raw, { ...source, comparisonRef: 'f'.repeat(40) }), undefined)!;
        assert.deepEqual(missing.newDependencies, noContext.newDependencies);
        await write('Cargo.toml', cargo(true).replace('rust_new', 'later_name'));
        const mismatch = buildReviewDigest(await enrichReviewDependencyChanges(raw, source), undefined)!;
        assert.deepEqual(mismatch.newDependencies, { count: 1, entries: [{ manifest: 'Pipfile', name: 'pip_new' }], incomplete: true });
        // Invalid syntax produces a partial digest, not a guessed empty table.
        await write('Cargo.toml', cargo(true) + '[incomplete\n');
        const invalid = await collectReviewDigest(source);
        assert.deepEqual(invalid!.newDependencies, mismatch.newDependencies);
    });
});

test('structural readers handle real dependency syntax and ignore unrelated sections', () => {
    const pyBefore = '[project]\ndependencies = ["Old_Pkg[extra]>=1"]\n[tool.poetry.dependencies]\npython = "^3.11"\n';
    const pyAfter = '[project]\ndependencies = ["old-pkg>=2", "httpx[http2]>=1"]\n[project.optional-dependencies]\ndev = ["pytest>=8"]\n[dependency-groups]\nci = [{include-group = "dev"}, "ruff"]\n[tool.poetry.dependencies]\npython = "^3.12"\n[tool.poetry.group.docs.dependencies]\nmkdocs = "*"\n[build-system]\nrequires = ["hatchling"]\n[tool.unrelated.dependencies]\nnot_a_package = "2"\n';
    assert.deepEqual(manifestDependencyAdditions('pyproject', pyBefore, pyAfter), ['httpx', 'pytest', 'ruff', 'mkdocs', 'hatchling']);
    assert.deepEqual(manifestDependencyAdditions('cargo', '[dependencies.serde]\nversion="1"\n', '[dependencies.serde]\nversion="2"\n[workspace.dependencies]\ntokio="1"\n[target.\'cfg(unix)\'.build-dependencies]\ncc="1"\n[package.metadata.dependencies]\nignored="1"\n'), ['tokio', 'cc']);
    assert.deepEqual(manifestDependencyAdditions('pubspec', 'dependencies:\n  http: ^1\n', 'dependencies:\n  http: ^2\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  test: any\nflutter:\n  assets: []\n'), ['flutter', 'test']);
    assert.throws(() => manifestDependencyAdditions('pubspec', '', 'dependencies: [malformed'), /Unsupported pubspec manifest/);
});
