import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(path.join(tmpdir(), 'propr-plan-base-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'test.sqlite');

// A fake GitHub repository: default branch main at sha-main, plus whatever branches were created.
const refs = new Map<string, string>();
const created: Array<{ ref: string; sha: string }> = [];
let createFailure: Error | null = null;
// Number of repository metadata reads that fail before GitHub recovers.
let failingRepoReads = 0;
let defaultBranch = 'main';

const auth = await import('../../core/src/auth/githubAuth.js');
await mock.module('../../core/src/auth/githubAuth.js', { namedExports: { ...auth,
  getAuthenticatedOctokit: async () => ({
    request: async (route: string, input: Record<string, unknown>) => {
      if (route === 'GET /repos/{owner}/{repo}') {
        if (failingRepoReads > 0) { failingRepoReads--; throw Object.assign(new Error('Server Error'), { status: 502 }); }
        return { data: { default_branch: defaultBranch } };
      }
      if (route === 'GET /repos/{owner}/{repo}/git/ref/{ref}') {
        const branch = String(input.ref).replace(/^heads\//, '');
        const sha = refs.get(branch);
        if (!sha) throw Object.assign(new Error('Not Found'), { status: 404 });
        return { data: { object: { sha } } };
      }
      if (route === 'POST /repos/{owner}/{repo}/git/refs') {
        if (createFailure) throw createFailure;
        const branch = String(input.ref).replace(/^refs\/heads\//, '');
        if (refs.has(branch)) throw Object.assign(new Error('Reference already exists'), { status: 422 });
        refs.set(branch, String(input.sha));
        created.push({ ref: String(input.ref), sha: String(input.sha) });
        return { data: {} };
      }
      throw new Error(`Unexpected route: ${route}`);
    },
  }),
} });

const core = await import('@propr/core');
const { preparePlanStartBaseBranch, sendPlanBaseBranchError } = await import('../routes/planBaseBranchGate.js');
await core.db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
after(async () => { await core.closeConnection(); await rm(root, { recursive: true, force: true }); });

beforeEach(() => {
  refs.clear();
  refs.set('main', 'sha-main');
  created.length = 0;
  createFailure = null;
  failingRepoReads = 0;
  defaultBranch = 'main';
});

const start = (contextConfig: unknown) => preparePlanStartBaseBranch({ owner: 'acme', repo: 'shop', contextConfig });

test('durable intake freezes the target without creating its missing ref', async () => {
  const request = { owner: 'acme', repo: 'shop', readOnly: true };
  assert.equal(await preparePlanStartBaseBranch({ ...request, contextConfig: { baseBranch: 'uncreated' } }), 'uncreated');
  defaultBranch = 'develop';
  assert.equal(await preparePlanStartBaseBranch({ ...request, contextConfig: {} }), 'develop');
  assert.equal(created.length, 0);
  assert.equal(refs.has('uncreated'), false);
});

test('a missing plan base branch is created from the default branch head once; a second plan reuses it', async () => {
  const config = JSON.stringify({ baseBranch: 'release-x' });
  assert.equal(await start(config), 'release-x');
  assert.deepEqual(created, [{ ref: 'refs/heads/release-x', sha: 'sha-main' }]);

  // A second plan with the same base branch starts on the existing branch.
  refs.set('main', 'sha-main-later');
  assert.equal(await start({ baseBranch: 'release-x' }), 'release-x');
  assert.equal(created.length, 1);
  assert.equal(refs.get('release-x'), 'sha-main');
});

test('a branch created concurrently by another start is reused', async () => {
  createFailure = Object.assign(new Error('Reference already exists'), { status: 422 });
  assert.equal(await start({ baseBranch: 'release-x' }), 'release-x');
});

test('a plan without a base branch, or with the default branch, uses the default branch and creates nothing', async () => {
  assert.equal(await start(JSON.stringify({ granularity: 'balanced' })), 'main');
  assert.equal(await start(null), 'main');
  assert.equal(await start({ baseBranch: 'main' }), 'main');
  assert.equal(created.length, 0);
});

test('a missing base branch is not created from a guessed default branch when the default cannot be read', async () => {
  // The repository defaults to develop but keeps an older main.
  defaultBranch = 'develop';
  refs.set('develop', 'sha-develop');
  failingRepoReads = Infinity;
  const failure = await start({ baseBranch: 'release-x' }).then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof core.PlanBaseBranchError);
  assert.equal(failure.baseBranch, 'release-x');
  assert.equal(created.length, 0);
  assert.equal(refs.has('release-x'), false);

  // Once the default branch can be read, the branch starts from its head.
  failingRepoReads = 0;
  assert.equal(await start({ baseBranch: 'release-x' }), 'release-x');
  assert.deepEqual(created, [{ ref: 'refs/heads/release-x', sha: 'sha-develop' }]);
});

test('an existing base branch is used even when the default branch cannot be read', async () => {
  refs.set('release-x', 'sha-release');
  failingRepoReads = Infinity;
  assert.equal(await start({ baseBranch: 'release-x' }), 'release-x');
  assert.equal(created.length, 0);
});

test('a base branch that cannot be created refuses the start with a clear error', async () => {
  createFailure = Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
  const failure = await start({ baseBranch: 'release-x' }).then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof core.PlanBaseBranchError);
  assert.equal(failure.code, 'PLAN_BASE_BRANCH_UNAVAILABLE');
  assert.match(failure.message, /release-x.*acme\/shop.*Resource not accessible/);

  const res = { statusCode: 200, body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
  assert.equal(sendPlanBaseBranchError(res as never, failure), true);
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, { error: failure.message, code: 'PLAN_BASE_BRANCH_UNAVAILABLE', baseBranch: 'release-x' });
  assert.equal(sendPlanBaseBranchError(res as never, new Error('other')), false);
});

test('the base branch of a plan issue is found through plan_issues', async () => {
  const { db } = core;
  await db('task_drafts').insert({ draft_id: 'plan-base', user_id: 'u1', repository: 'acme/shop', name: 'Plan', initial_prompt: 'p',
    status: 'executed', context_config: JSON.stringify({ baseBranch: 'release-x' }) });
  await db('task_drafts').insert({ draft_id: 'plan-default', user_id: 'u1', repository: 'acme/shop', name: 'Plan', initial_prompt: 'p',
    status: 'executed', context_config: JSON.stringify({}) });
  await db('plan_issues').insert({ draft_id: 'plan-base', repository: 'acme/shop', issue_number: 7, status: 'pending' });
  await db('plan_issues').insert({ draft_id: 'plan-default', repository: 'acme/shop', issue_number: 8, status: 'pending' });
  assert.equal(await core.findPlanBaseBranchForIssue('acme/shop', 7), 'release-x');
  assert.equal(await core.findPlanBaseBranchForIssue('acme/shop', 8), null);
  assert.equal(await core.findPlanBaseBranchForIssue('acme/shop', 9), null);
  assert.equal(await core.findPlanBaseBranchForEpicBranch('acme/shop', '7-epic-big-plan-abc'), 'release-x');
  assert.equal(await core.findPlanBaseBranchForEpicBranch('acme/shop', 'feature-x'), null);
});
