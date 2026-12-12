import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { proveEpicCoverage, type IssueLanding } from '../src/jobs/epicCoverageGit.js';
import { classifyOmittedCoverage } from '../src/jobs/epicCoverageOmissions.js';
import { assemblePRDiff, diffRetentionOrder, preparePRDiffWithOrder } from '../src/jobs/prDiffFormatting.js';
import { SECTION_BOUNDARY_SLACK_TOKENS, selectDiffFiles } from '../src/jobs/reviewDiffSelection.js';
import { ReviewTokenEstimator } from '../src/jobs/reviewTokenEstimator.js';

function repository(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'propr-epic-proof-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test'); git('config', 'commit.gpgsign', 'false');
    const tip = () => git('rev-parse', 'HEAD');
    const commit = (name: string, value: string) => { writeFileSync(join(dir, name), value); git('add', '--', name); git('commit', '-m', 'fixture change'); return tip(); };
    const base = commit('common.ts', 'original\n');
    git('switch', '-c', 'epic');
    const land = (pr: number, files: string[], squash = false): IssueLanding => {
        git('switch', '-c', 'issue-' + pr);
        for (const file of files) commit(file, 'reviewed ' + pr);
        const head = tip();
        git('switch', 'epic');
        if (squash) { git('merge', '--squash', 'issue-' + pr); git('commit', '-m', 'squash'); }
        else git('merge', '--no-ff', 'issue-' + pr, '-m', 'land');
        return { head, landed: tip(), review: { head, pr, task: 'review-' + pr } };
    };
    return { dir, git, tip, commit, land, base };
}

test('two reviewed plan PRs survive normal/squash landing and a clean base sync; direct and foreign work cannot be laundered by a later passing review', async t => {
    const { dir, git, tip, commit, land } = repository(t);
    commit('direct.ts', 'initial direct');
    const a = land(10, ['a.ts', 'both.ts', 'touched-again.ts', 'direct.ts']);
    const b = land(11, ['b.ts', 'both.ts'], true);
    git('switch', 'main'); const newBase = commit('base.ts', 'new base');
    git('switch', 'epic'); git('merge', '--no-ff', 'main', '-m', 'base sync');
    git('switch', '-c', 'foreign'); commit('foreign.ts', 'unrelated to plan');
    git('switch', 'epic'); git('merge', '--no-ff', 'foreign', '-m', 'outside plan');
    commit('touched-again.ts', 'ad hoc change after review');
    const failed = land(12, ['nogo.ts']); delete failed.review;
    const all = ['a.ts', 'b.ts', 'both.ts', 'direct.ts', 'touched-again.ts', 'foreign.ts', 'nogo.ts'];
    const evidence = await proveEpicCoverage(dir, { base: newBase, head: tip(), changed: all, landings: [a, b, failed] });
    assert.deepEqual([...evidence.keys()], all.slice(0, 3));
    const coverage = classifyOmittedCoverage(all, evidence)!;
    assert.equal(coverage.covered, 3);
    assert.deepEqual(coverage.reviews.map(r => [r.pr, r.files]), [[10, 2], [11, 2]]);
    assert.deepEqual(coverage.uncovered, all.slice(3));
});

test('a base conflict resolved to the exact reviewed side is still a conflict resolution, while unrelated files stay proven', async t => {
    const { dir, git, tip, commit, land } = repository(t);
    const sub = land(10, ['common.ts', 'untouched.ts']);
    git('switch', 'main'); const base = commit('common.ts', 'chose something else\n');
    git('switch', 'epic');
    assert.throws(() => git('merge', '--no-ff', 'main', '-m', 'base sync'));
    git('checkout', '--ours', 'common.ts'); git('add', 'common.ts'); git('commit', '-m', 'manual resolution');
    const proved = await proveEpicCoverage(dir, { base, head: tip(), changed: ['common.ts', 'untouched.ts'], landings: [sub] });
    assert.deepEqual([...proved.keys()], ['untouched.ts']);
});

test('an original head mismatch, custom merge driver, or direct edit of a logically renamed file gives no credit', async t => {
    const { dir, git, tip, commit, land, base } = repository(t);
    const good = land(9, ['old.ts']);
    assert.equal((await proveEpicCoverage(dir, { base, head: tip(), changed: ['old.ts'], landings: [{ ...good, head: base }] })).size, 0);
    commit('old.ts', 'long running direct change\n');
    git('switch', '-c', 'rename'); git('mv', 'old.ts', 'new.ts'); git('commit', '-m', 'move'); const head = tip();
    git('switch', 'epic'); git('merge', '--no-ff', 'rename', '-m', 'land');
    const rename = { head, landed: tip(), review: { head, pr: 12, task: 'rename-review' } };
    assert.equal((await proveEpicCoverage(dir, { base, head: tip(), changed: ['new.ts'], landings: [good, rename] })).size, 0);
    git('config', 'merge.example.driver', 'false');
    assert.equal((await proveEpicCoverage(dir, { base, head: good.landed, changed: ['old.ts'], landings: [good] })).size, 0);
});

test('both the byte guard and token budget rank uncovered paths ahead of equally sized credited files', () => {
    const files = ['a.ts', 'b.ts', 'z.ts'].map(filename => ({ filename, additions: 1, deletions: 1, status: 'modified', patch: '+replacement\n-original' }));
    const proven = new Set(['a.ts', 'b.ts']);
    const full = preparePRDiffWithOrder(files, 100000, { priorityFiles: new Set(['a.ts']), subReviewFiles: proven });
    assert.equal(diffRetentionOrder(full)[0].filename, 'z.ts');
    const guard = preparePRDiffWithOrder(files, full.files[0].section.length + 1, { subReviewFiles: proven });
    assert.deepEqual(guard.files.map(f => f.filename), ['z.ts']);
    const estimator = new ReviewTokenEstimator('generic-calibrated');
    const n = estimator.estimate(assemblePRDiff(full, new Set()).diff, { cache: false })
        + estimator.estimate(full.files.find(f => f.filename === 'z.ts')!.section) + SECTION_BOUNDARY_SLACK_TOKENS;
    const first = selectDiffFiles(full, n, estimator);
    assert.deepEqual(first.includedFiles, ['z.ts']);
    assert.match(first.diff, /2 of 2 omitted files have passing sub-PR review coverage/);
});


test('complete plan collector ties a merged PR to its exact base/ref and its reviewed Git head, ignores skipped issues, and refuses truncated inventories', async t => {
    const { closeConnection } = await import('@propr/core');
    t.after(() => closeConnection());
    const { collectEpicSubReviewCoverage } = await import('../src/jobs/epicSubReviewCoverage.js');
    const { dir, base, land } = repository(t);
    const sub = land(7, ['feature.ts', 'another.ts']);
    const plan = { complete: true, headSha: sub.landed, epicBranch: 'epic', prNumber: 40,
        issues: [{ progress: 'merged', prNumber: 7 }, { progress: 'skipped', prNumber: null }] } as never;
    const calls: number[] = [];
    let branch = 'epic';
    const github = { request: async (_route: string, args: { pull_number: number }) => {
        calls.push(args.pull_number);
        return { data: { merged: true, head: { sha: sub.head }, merge_commit_sha: sub.landed, base: { ref: branch, repo: { full_name: 'acme/repo' } } } };
    } };
    const ref = { owner: 'acme', repo: 'repo', base, changed: ['feature.ts', 'another.ts'], github: github as never,
        githubToken: 'unused', logger: { warn() {} } as never };
    const deps = { prepareObjects: async () => dir, scores: async () => [{ task_id: 'r7', score: 9, goal: 8, goal_reached: 1, blocker_count: 0, head_sha: sub.head }] as never };
    assert.deepEqual([...(await collectEpicSubReviewCoverage(plan, ref, deps))!.keys()], ref.changed);
    assert.deepEqual(calls, [7]);
    assert.equal((await collectEpicSubReviewCoverage(plan, { ...ref, changed: ['feature.ts'] }, deps))!.size, 0);
    branch = 'other-epic'; assert.equal(await collectEpicSubReviewCoverage(plan, ref, deps), undefined);
    const before = calls.length;
    assert.equal(await collectEpicSubReviewCoverage({ ...plan as object, complete: false } as never, ref, deps), undefined);
    assert.equal(calls.length, before, 'incomplete plans do not read sub-PR data');
});
