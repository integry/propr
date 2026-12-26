import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { normalizeSummarizationBranch } from '../packages/core/src/config/configManagerSummarizationState.js';

let status: string | undefined = 'completed';
let writes: string[] = [];
let workerStatus = 'completed';
let enqueueError: Error | undefined;
let statusError: Error | undefined;
let statusAfterFetch: string | undefined;
let fetchError: Error | undefined;
let fetchFailure: string | undefined;
let statusBeforeReject: string | undefined;
let payloads: { fullReindex: boolean; baseBranch: string }[] = [];
let expectedBranch = 'release';
let correlationCounter = 0;
let existingJobs: Array<{ data: { repository: string; baseBranch: string } }> = [];
let fetchedBranches: Array<string | undefined> = [];
let preparedBranches: Array<string | undefined> = [];
let cooldownBranches: string[] = [];

const db = Object.assign((table: string) => {
  assert.equal(table, 'repositories');
  return {
    where: (filter: Record<string, string>) => {
      assert.equal(filter.full_name, 'owner/repo');
      assert.equal(filter.branch, expectedBranch);
      return {
        first: async () => status === undefined ? undefined : { indexing_status: status },
        update: async (data: { indexing_status: string; updated_at: unknown }) => {
          assert.equal(filter.indexing_status, 'indexing');
          assert.deepEqual(Object.keys(data).sort(), ['indexing_status', 'updated_at'],
            'rollback must preserve indexing completion metadata');
          if (status !== filter.indexing_status) return 0;
          writes.push(data.indexing_status);
          status = data.indexing_status;
          return 1;
        },
      };
    },
  };
}, { fn: { now: () => 'now' } });

mock.module('@propr/core', {
  namedExports: {
    loadSummarizationSettings: async () => ({ enabled: true, agent_alias: 'test' }),
    normalizeSummarizationBranch,
    getSummarizationCooldown: async (_repository: string, branch: string) => { cooldownBranches.push(branch); return null; },
    getIndexingQueue: async () => ({
      getJobs: async () => existingJobs,
      add: async (_name: string, data: { fullReindex: boolean; baseBranch: string }) => {
        payloads.push(data);
        assert.equal(status, 'indexing', 'queued work must already be marked indexing');
        if (enqueueError) {
          if (statusBeforeReject) status = statusBeforeReject;
          throw enqueueError;
        }
        // The worker finishes before Redis acknowledges enqueueing to the API.
        status = workerStatus;
        return { id: 'index-test' };
      },
    }),
    generateCorrelationId: () => `test-${++correlationCounter}`,
    ensureRepoCloned: async ({ baseBranch }: { baseBranch?: string }) => { preparedBranches.push(baseBranch); return '/tmp/index-test'; },
    getRepoUrl: () => 'https://example.com/owner/repo',
    getAuthenticatedOctokit: async () => ({ auth: async () => ({ token: 'fixture' }) }),
    fetchLatestChanges: async ({ branch }: { branch?: string }) => {
      fetchedBranches.push(branch);
      if (fetchError) throw fetchError;
      if (fetchFailure) return { success: false, error: fetchFailure };
      if (statusAfterFetch) status = statusAfterFetch;
      return { success: true };
    },
    updateRepositoryStatus: async (_repo: string, next: string, branch: string) => {
      assert.equal(branch, expectedBranch);
      if (statusError) throw statusError;
      writes.push(next);
      status = next;
    },
    requestIndexingCancellation: async () => {},
    db,
  },
});

const { queueIndexingJob, queueResummarizationForAllRepos } = await import('../packages/api/routes/indexingQueueHelpers.js');

beforeEach(() => {
  status = 'completed';
  writes = [];
  workerStatus = 'completed';
  enqueueError = undefined;
  statusError = undefined;
  statusAfterFetch = undefined;
  fetchError = undefined;
  fetchFailure = undefined;
  statusBeforeReject = undefined;
  payloads = [];
  expectedBranch = 'release';
  correlationCounter = 0;
  existingJobs = [];
  fetchedBranches = [];
  preparedBranches = [];
  cooldownBranches = [];
});

for (const terminal of ['completed', 'failed']) {
  test(`enqueueing preserves a fast worker's ${terminal} status`, async () => {
    workerStatus = terminal;
    const result = await queueIndexingJob('owner/repo', false, 'release');
    assert.equal(result.success, true);
    assert.equal(result.baseBranch, 'release');
    assert.equal(status, terminal);
    assert.deepEqual(writes, ['indexing']);
  });
}

for (const initialStatus of ['completed', 'idle', 'failed', undefined]) {
  for (const fullReindex of [true, false]) {
    test(`rejected ${fullReindex ? 'full' : 'incremental'} enqueue restores ${initialStatus ?? 'new repository'} status and preserves retry semantics`, async () => {
      status = initialStatus;
      enqueueError = new Error('Redis unavailable');
      await assert.rejects(queueIndexingJob('owner/repo', fullReindex, 'release'), enqueueError);
      assert.equal(status, initialStatus ?? 'idle');
      assert.deepEqual(writes, ['indexing', initialStatus ?? 'idle']);

      enqueueError = undefined;
      const result = await queueIndexingJob('owner/repo', true, 'release');
      assert.equal(result.success, true);
      assert.equal(payloads[0].fullReindex, fullReindex && initialStatus !== 'failed');
      assert.equal(payloads[1].fullReindex, initialStatus !== 'failed',
        'only execution failure should cause a full request to resume');
    });
  }
}

test('rollback and retry use the normalized default branch', async () => {
  expectedBranch = 'HEAD';
  enqueueError = new Error('Redis unavailable');
  await assert.rejects(queueIndexingJob('owner/repo', true), enqueueError);
  assert.equal(status, 'completed');
  enqueueError = undefined;
  const result = await queueIndexingJob('owner/repo', true);
  assert.equal(result.baseBranch, 'HEAD');
  assert.deepEqual(payloads.map(data => [data.baseBranch, data.fullReindex]), [
    ['HEAD', true], ['HEAD', true],
  ]);
});

test('snapshot is taken after repository preparation finishes', async () => {
  status = 'failed';
  statusAfterFetch = 'completed';
  enqueueError = new Error('Redis unavailable');
  await assert.rejects(queueIndexingJob('owner/repo', true, 'release'), enqueueError);
  assert.equal(status, 'completed');
  assert.equal(payloads[0].fullReindex, true);
});

for (const terminal of ['completed', 'failed', 'idle']) {
  test(`enqueue rejection preserves a concurrent worker's ${terminal} status`, async () => {
    enqueueError = new Error('Redis acknowledgement lost');
    statusBeforeReject = terminal;
    await assert.rejects(queueIndexingJob('owner/repo', true, 'release'), enqueueError);
    assert.equal(status, terminal);
    assert.deepEqual(writes, ['indexing']);
  });
}

test('status persistence failure prevents enqueueing', async () => {
  statusError = new Error('Database unavailable');
  await assert.rejects(queueIndexingJob('owner/repo', false, 'release'), statusError);
  assert.equal(status, 'completed');
});


for (const name of ['RepositoryRepairRequiredError', 'RepositoryPreparationBusyError']) {
  test(`${name} from the fetch stops preparation before indexing is queued`, async () => {
    fetchError = Object.assign(new Error(`Preparation stopped: ${name}`), { name });
    const result = await queueIndexingJob('owner/repo', false, 'release');
    assert.deepEqual(result, { success: false, error: fetchError.message });
    assert.deepEqual(writes, []);
    assert.deepEqual(payloads, []);
  });
}


test('a failed tracked branch fetch does not enqueue or modify indexing status', async () => {
  fetchFailure = 'Remote default branch is not advertised';
  const result = await queueIndexingJob('owner/repo', true, 'release');
  assert.deepEqual(result, { success: false, error: `Failed to fetch tracked branch: ${fetchFailure}` });
  assert.deepEqual(writes, []);
  assert.deepEqual(payloads, []);
});


for (const branch of ['main\u00a0', 'main\u2028inside', '\u00a0']) {
  test(`explicit Unicode ref ${JSON.stringify(branch)} stays exact through queue, status, preparation and cooldown`, async () => {
    expectedBranch = branch;
    existingJobs = ['main', 'HEAD'].map(baseBranch => ({ data: { repository: 'owner/repo', baseBranch } }));
    const result = await queueIndexingJob('owner/repo', false, branch);
    assert.equal(result.success, true);
    assert.equal(result.baseBranch, branch);
    assert.deepEqual(preparedBranches, [branch]);
    assert.deepEqual(fetchedBranches, [branch]);
    assert.deepEqual(cooldownBranches, [branch]);
    assert.deepEqual(payloads.map(data => data.baseBranch), [branch]);
    assert.equal(status, 'completed');
    existingJobs.push({ data: { repository: 'owner/repo', baseBranch: branch } });
    assert.equal((await queueIndexingJob('owner/repo', false, branch)).success, false);
    assert.equal(payloads.length, 1);
  });
}

test('only an absent or empty indexing branch selects HEAD', () => {
  assert.equal(normalizeSummarizationBranch(undefined), 'HEAD');
  assert.equal(normalizeSummarizationBranch(''), 'HEAD');
  assert.equal(normalizeSummarizationBranch(' '), ' ', 'invalid explicit ASCII whitespace must reach ref validation, not default');
});


test('bulk reindex keeps distinct refs even when job ID readable parts sanitize alike', async () => {
  const branches = ['main\u00a0', 'main\u2028'];
  const queued: Array<{ branch: string; id: string }> = [];
  const prepared: Array<string | undefined> = [];
  const fetched: Array<string | undefined> = [];
  const queue = {
    getJobs: async () => [{ data: { repository: 'owner/repo', baseBranch: 'main' } }],
    add: async (_name: string, data: { baseBranch: string }, opts: { jobId: string }) => {
      queued.push({ branch: data.baseBranch, id: opts.jobId });
    },
  };
  const result = await queueResummarizationForAllRepos({ deps: {
    loadMonitoredReposRaw: async () => ['main', ...branches].map(baseBranch => ({ name: 'owner/repo', enabled: true, baseBranch, id: baseBranch })),
    getIndexingQueue: async () => queue as never,
    getAuthenticatedOctokit: async () => ({ auth: async () => ({ token: 'fixture' }) }) as never,
    getSummarizationCooldown: async () => null,
    ensureRepoCloned: async ({ baseBranch }) => { prepared.push(baseBranch); return '/tmp/index-test'; },
    fetchLatestChanges: async ({ branch }) => { fetched.push(branch); return { success: true, repoPath: '/tmp/index-test' }; },
    getRepoUrl: () => 'https://example.com/owner/repo',
  } });
  assert.deepEqual(result, { queued: 2, skippedCooldown: 0, skippedAlreadyQueued: 1, failedClone: 0 });
  assert.deepEqual(prepared, branches);
  assert.deepEqual(fetched, branches);
  assert.deepEqual(queued.map(job => job.branch), branches);
  assert.equal(new Set(queued.map(job => job.id)).size, 2);
});
