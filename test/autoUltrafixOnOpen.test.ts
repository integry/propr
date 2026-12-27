import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { autoUltrafixOpenIdentity, sameAutoUltrafixOpenIdentity, type AutoUltrafixOpenReceipt } from '../packages/core/src/webhook/autoUltrafixOpenIdentity.js';
import { createUltrafixRedis, withResumeIndex } from './fixtures/ultrafixRedisDouble.js';
import { getUltrafixAutomaticWorkEpoch, invalidateUltrafixAutomaticWork } from '../src/jobs/ultrafixAutomaticWorkEpoch.js';
import { getUltrafixStepJobId } from '../src/jobs/ultrafixStepIdentity.js';
import { advanceAutoStartup, readAutoStartup, reserveAutoUltrafixStartup } from '../src/jobs/autoUltrafixStartupStore.js';
import type { StartLoopOptions, UltrafixLoopState } from '../src/jobs/ultrafixOrchestrationService.js';

const identity = { owner: 'org', repo: 'repo', pr: 12 };
const stepId = (action: 'review' | 'fix' | 'validate', workEpoch: number, stepNumber: number) => getUltrafixStepJobId('org', 'repo', 12, { action, workEpoch, stepNumber });
const firstJob = stepId('review', 1, 1);
const head = 'a'.repeat(40), base = 'b'.repeat(40);
const repository = { id: 21, full_name: 'org/repo', html_url: 'https://github.com/org/repo' };
const createPull = () => ({ id: 123, number: 12, state: 'open', draft: false, head: { ref: 'feature', sha: head, repo: repository },
    base: { ref: 'main', sha: base, repo: repository }, labels: [{ name: 'AI' }], auto_merge: null, body: '' });
let pull = createPull();
const receipt = (): AutoUltrafixOpenReceipt => ({ ...autoUltrafixOpenIdentity(createPull())!, source: 'webhook', actor: 'owner', action: 'opened', deliveryId: 'delivery-1' });
const log = { info: mock.fn(), warn: mock.fn(), error: mock.fn() } as never;
let enabled = true, actor = true, planned = false, lookup: 'self' | 'foreign' | 'unknown' = 'self';
let onLock = () => {}, beforeQueue = () => {}, labelLost = false, enqueueLost: 'accepted' | 'absent' | false = false;
let labelWrites = 0, queueWrites = 0;
const jobs = new Map<string, { name: string; data: { repoOwner: string; repoName: string; pullRequestNumber: number; commandMode: string; ultrafixMeta: { workEpoch: number; autoOpenReceiptId: string; autoOpenStepId: string } }; getState: () => Promise<string> }>();
const request = mock.fn(async (route: string) => {
    if (route.startsWith('POST')) { labelWrites++; pull.labels.push({ name: 'ultrafix' }); if (labelLost) throw new Error('label ACK lost'); }
    return { data: pull };
});
const defaultState = (options: StartLoopOptions) => ({ ...options, goal: options.goal ?? 8, maxCycles: options.maxCycles ?? 4, pauseSeconds: 30, reviewModel: 'reviewer',
    lastAction: null, lastActionTimestamp: null, cycleCount: 0, reviewCount: 0, fixCount: 0, active: true, completionStatus: null, completionReason: null, finalScore: null, completedAt: null }) as UltrafixLoopState;
mock.module('@propr/core', { namedExports: {
    autoUltrafixOpenIdentity, sameAutoUltrafixOpenIdentity, isAutoUltrafixActorAuthorized: () => actor,
    readPrOriginRegistry: async () => () => lookup, findPlanIssueByRepoAndPR: async (_repo: string, _pr: number, options: { throwOnError: boolean; caseInsensitiveRepository: boolean }) => { assert.deepEqual(options, { throwOnError: true, caseInsensitiveRepository: true }); return planned ? {} : null; },
    isAutoUltrafixOnOpenEnabledForRepository: async () => enabled, getConfigStrict: async () => false, extractLlmFromLabels: () => null,
    getAuthenticatedOctokit: async () => ({ request }), withUltrafixLabelTransition: async (_r: unknown, _i: unknown, run: (assertHeld: () => Promise<void>) => unknown) => { onLock(); return run(async () => {}); },
    isEpicBranch: (ref: string) => ref === 'epic', hasValidTriggerLabel: (labels: Array<{ name: string }>) => labels.some(label => label.name === 'AI'),
    loadUltrafixReviewPanelSize: () => 3, loadPrReviewModel: () => 'reviewer', loadUltrafixMaxCycles: () => 4, loadUltrafixPauseSeconds: () => 30,
    loadUltrafixRatingGoal: () => 8, loadUltrafixValidation: () => 'static', getIssueQueue: async () => ({ getJob: async (id: string) => jobs.get(id) }),
} });
mock.module('../src/jobs/ultrafixOrchestrationService.js', { namedExports: { createDefaultState: defaultState, getUltrafixAutomaticWorkEpoch } });
mock.module('../src/jobs/ultrafixLoopContinuationHelpers.js', { namedExports: {
    enqueueNextStep: async (params: { ultrafixMeta: { workEpoch: number; autoOpenReceiptId: string }; beforeInitialAutoOpenAdd: () => Promise<void> }) => {
        beforeQueue(); await params.beforeInitialAutoOpenAdd(); queueWrites++;
        if (enqueueLost !== 'absent') jobs.set(firstJob, { name: 'processPullRequestComment', data: { repoOwner: 'org', repoName: 'repo', pullRequestNumber: 12, commandMode: 'review', ultrafixMeta: { ...params.ultrafixMeta, autoOpenStepId: firstJob } }, getState: async () => 'waiting' });
        if (enqueueLost) throw new Error('enqueue ACK lost');
        return true;
    },
} });
mock.module('../src/jobs/pullRequestStatusSignal.js', { namedExports: { signalPullRequestStatus: () => {} } });
const { autoUltrafixOnOpen, reconcileAutoUltrafixStartup, authorizeOwnedInitialAutoUltrafixJob } = await import('../src/jobs/autoUltrafixOnOpen.js');

function fixture() {
    pull = createPull(); enabled = actor = true; planned = false; lookup = 'self'; onLock = () => {}; beforeQueue = () => {}; labelLost = false; enqueueLost = false;
    labelWrites = queueWrites = 0; jobs.clear();
    const redis = withResumeIndex(createUltrafixRedis());
    const runtime = { redisClient: redis as never, correlatedLogger: log };
    const params = { owner: 'org', repo: 'repo', pullRequestNumber: 12, ...runtime, correlationId: 'fixture', receipt: receipt() };
    const get = () => readAutoStartup(runtime.redisClient, identity);
    async function expire() { const snapshot = await get(); assert.ok(snapshot); snapshot.state.autoOpenStartup.deadline = 0; await redis.set('ultrafix:state:org:repo:12', JSON.stringify(snapshot.state)); }
    const job = { id: firstJob, data: { repoOwner: 'org', repoName: 'repo', pullRequestNumber: 12, commandMode: 'review', ultrafixMeta: { workEpoch: 1, autoOpenReceiptId: firstJob, autoOpenStepId: firstJob } } };
    return { redis, runtime, params, get, expire, job };
}

test('current authorized exact event admits one lifetime only, including after stop, new head and restart', async () => {
    const f = fixture();
    await autoUltrafixOnOpen(f.params); await autoUltrafixOnOpen(f.params);
    assert.equal(labelWrites, 1); assert.equal(queueWrites, 1);
    assert.equal((await f.get())?.state.autoOpenStartup.phase, 'admitted');
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(f.job, f.runtime), true);
    await invalidateUltrafixAutomaticWork(f.runtime.redisClient, 'org', 'repo', 12);
    await f.redis.del('ultrafix:state:org:repo:12'); pull.labels = [{ name: 'AI' }]; pull.head.sha = 'c'.repeat(40);
    await autoUltrafixOnOpen(f.params);
    await autoUltrafixOnOpen({ ...f.params, receipt: { ...receipt(), head: pull.head.sha, deliveryId: 'new-delivery' } });
    assert.equal(labelWrites, 1); assert.equal(queueWrites, 1);
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(f.job, f.runtime), false);
});

test('delayed H event cannot authorize H2, foreign/unknown owner cannot authorize independent installations', async () => {
    const f = fixture(); pull.head.sha = 'c'.repeat(40); await autoUltrafixOnOpen(f.params);
    pull = createPull(); lookup = 'foreign'; await autoUltrafixOnOpen(f.params);
    const other = withResumeIndex(createUltrafixRedis()); lookup = 'unknown'; await autoUltrafixOnOpen({ ...f.params, redisClient: other as never });
    assert.equal(labelWrites, 0); assert.equal(queueWrites, 0); assert.equal(await f.get(), null);
});

test('lock-time opt-out, invalid actor, draft, epic, explicit label, and plan policy remain ineligible', async () => {
    const f = fixture(); onLock = () => { enabled = false; }; await autoUltrafixOnOpen(f.params);
    onLock = () => {}; enabled = true; actor = false; await autoUltrafixOnOpen(f.params); actor = true;
    pull.draft = true; await autoUltrafixOnOpen(f.params); pull.draft = false;
    pull.labels.push({ name: 'no-auto-ultrafix' }); await autoUltrafixOnOpen(f.params); pull.labels.pop();
    planned = true; await autoUltrafixOnOpen(f.params); planned = false;
    pull.head.ref = 'epic'; await autoUltrafixOnOpen({ ...f.params, receipt: { ...receipt(), headRef: 'epic' } });
    assert.equal(queueWrites, 0); assert.equal(labelWrites, 0); assert.equal(await f.get(), null);
});

test('lost label ACK remains durable, fails closed when expired, never deletes/re-adds or admits any job', async () => {
    const f = fixture(); labelLost = true; await autoUltrafixOnOpen(f.params);
    assert.equal((await f.get())?.state.autoOpenStartup.phase, 'label-uncertain'); assert.equal(f.redis.index.size, 1);
    await reconcileAutoUltrafixStartup(identity, f.runtime); assert.equal(labelWrites, 1); assert.equal(queueWrites, 0);
    await f.expire(); await reconcileAutoUltrafixStartup(identity, f.runtime);
    assert.equal((await f.get())?.state.completionStatus, 'failed'); assert.equal(await getUltrafixAutomaticWorkEpoch(f.runtime.redisClient, 'org', 'repo', 12), 2);
    assert.ok(pull.labels.some(label => label.name === 'ultrafix')); assert.equal(labelWrites, 1);
});

test('lost enqueue ACK recovers only an exact live job; a missing job is never re-enqueued', async () => {
    let f = fixture(); enqueueLost = 'accepted'; await autoUltrafixOnOpen(f.params);
    assert.equal((await f.get())?.state.autoOpenStartup.phase, 'enqueue-uncertain');
    await reconcileAutoUltrafixStartup(identity, f.runtime); assert.equal((await f.get())?.state.autoOpenStartup.phase, 'admitted');
    assert.equal(queueWrites, 1); assert.equal(await authorizeOwnedInitialAutoUltrafixJob(f.job, f.runtime), true);
    f = fixture(); enqueueLost = 'absent'; await autoUltrafixOnOpen(f.params); await f.expire(); await reconcileAutoUltrafixStartup(identity, f.runtime);
    assert.equal((await f.get())?.state.completionStatus, 'failed'); assert.equal(queueWrites, 1);
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(f.job, f.runtime), false);
});

test('late revocation fences queued initial work and stale recovery cannot modify a replacement epoch', async () => {
    let f = fixture(); await autoUltrafixOnOpen(f.params); enabled = false;
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(f.job, f.runtime), false);
    assert.equal((await f.get())?.state.completionStatus, 'failed');
    f = fixture(); labelLost = true; await autoUltrafixOnOpen(f.params); await f.expire();
    await invalidateUltrafixAutomaticWork(f.runtime.redisClient, 'org', 'repo', 12);
    const replacement = { active: true, workEpoch: 2, reviewCount: 0 };
    await f.redis.set('ultrafix:state:org:repo:12', JSON.stringify(replacement));
    await reconcileAutoUltrafixStartup(identity, f.runtime);
    assert.equal(await f.redis.get('ultrafix:state:org:repo:12'), JSON.stringify(replacement));
});


test('opt-out during queue preparation and a different actual review head fence the admitted epoch', async () => {
    let f = fixture(); beforeQueue = () => { enabled = false; }; await autoUltrafixOnOpen(f.params);
    assert.equal(labelWrites, 1); assert.equal(queueWrites, 0); assert.equal((await f.get())?.state.completionStatus, 'failed');
    f = fixture(); await autoUltrafixOnOpen(f.params);
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(f.job, f.runtime, 'c'.repeat(40)), false);
    assert.equal((await f.get())?.state.completionStatus, 'failed');
});


test('restart resumes only durable pre-mutation and confirmed-label phases, each exactly once', async () => {
    for (const phase of ['reserved', 'label-confirmed'] as const) {
        const f = fixture();
        const state = defaultState({ ...identity, workEpoch: 1 });
        assert.ok(await reserveAutoUltrafixStartup(f.runtime.redisClient, { ...state, autoOpenStartup: { receipt: receipt(), jobId: firstJob, phase: 'reserved', deadline: Date.now() + 10000 } }));
        if (phase === 'label-confirmed') {
            const snapshot = await f.get(); assert.ok(snapshot);
            pull.labels.push({ name: 'ultrafix' });
            assert.ok(await advanceAutoStartup(f.runtime.redisClient, snapshot, 'label-confirmed'));
        }
        await reconcileAutoUltrafixStartup(identity, f.runtime); await reconcileAutoUltrafixStartup(identity, f.runtime);
        assert.equal(labelWrites, phase === 'reserved' ? 1 : 0); assert.equal(queueWrites, 1);
        assert.equal((await f.get())?.state.autoOpenStartup.phase, 'admitted');
    }
});

test('exact local publication can establish ownership without a configured registry; unknown configured registry denies', async t => {
    const original = process.env.PROPR_PR_ORIGIN_REGISTRY_FILE;
    t.after(() => { if (original === undefined) delete process.env.PROPR_PR_ORIGIN_REGISTRY_FILE; else process.env.PROPR_PR_ORIGIN_REGISTRY_FILE = original; });
    delete process.env.PROPR_PR_ORIGIN_REGISTRY_FILE;
    const { autoUltrafixPublicationReceipt } = await import('../src/jobs/autoUltrafixPublicationReceipt.js');
    const expected = { repository: 'org/repo', head, headRef: 'feature', baseRef: 'main', publicationId: 'fixture-task' };
    const proof = await autoUltrafixPublicationReceipt(createPull(), expected); assert.ok(proof);
    assert.equal(await autoUltrafixPublicationReceipt(createPull(), { ...expected, head: 'c'.repeat(40) }), undefined);
    let f = fixture(); lookup = 'unknown'; await autoUltrafixOnOpen({ ...f.params, receipt: proof }); assert.equal(queueWrites, 1);
    f = fixture(); lookup = 'unknown'; process.env.PROPR_PR_ORIGIN_REGISTRY_FILE = '/synthetic/unreadable-registry';
    await autoUltrafixOnOpen({ ...f.params, receipt: proof }); assert.equal(queueWrites, 0); assert.equal(labelWrites, 0);
});

test('a labeled event cannot use a different live managed label after its exact trigger is retired', async () => {
    const f = fixture(); pull.labels.push({ name: 'old-trigger' });
    await autoUltrafixOnOpen({ ...f.params, receipt: { ...receipt(), action: 'labeled', triggerLabel: 'old-trigger' } });
    assert.equal(labelWrites, 0); assert.equal(queueWrites, 0);
});


test('two physical recovery clones preserve one logical first review; the consumed clone cannot bypass head or opt-out', async () => {
    const f = fixture(); await autoUltrafixOnOpen(f.params);
    const firstClone = { ...f.job, id: 'recovery-job-one' };
    const secondClone = { ...f.job, id: 'recovery-job-two' };
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(firstClone, f.runtime), true);
    const completed = await f.get(); assert.ok(completed);
    completed.state.reviewCount = 1; completed.state.lastAction = 'review';
    await f.redis.set('ultrafix:state:org:repo:12', JSON.stringify(completed.state));
    enabled = false; pull.head.sha = 'c'.repeat(40);
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(secondClone, f.runtime), false);
    const next = { id: 'later-fix-recovery', data: { ...f.job.data, commandMode: 'fix', ultrafixMeta: { ...f.job.data.ultrafixMeta, autoOpenStepId: stepId('fix', 1, 1) } } };
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(next, f.runtime), true, 'legitimate later step retains normal ongoing-loop policy');
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob({ ...next, data: { ...next.data, ultrafixMeta: { ...next.data.ultrafixMeta, autoOpenStepId: 'forged' } } }, f.runtime), false);
    completed.state.fixCount = 1; await f.redis.set('ultrafix:state:org:repo:12', JSON.stringify(completed.state));
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(next, f.runtime), false, 'completed later step clone is also consumed');
});

test('automatic validation is bound to the review whose findings it checks, not the fix count', async () => {
    const f = fixture(); await autoUltrafixOnOpen(f.params);
    const snapshot = await f.get(); assert.ok(snapshot);
    const state = snapshot.state;
    async function setCounts(reviewCount: number, lastAction: 'review' | 'validate' | 'fix') {
        state.reviewCount = reviewCount; state.lastAction = lastAction; state.fixCount = 0;
        await f.redis.set('ultrafix:state:org:repo:12', JSON.stringify(state));
    }
    function validation(stepNumber: number) {
        return { id: `physical-recovery-validation-${stepNumber}`, data: { ...f.job.data, commandMode: 'validate', ultrafixMeta: { ...f.job.data.ultrafixMeta, autoOpenStepId: stepId('validate', 1, stepNumber) } } };
    }
    const first = validation(1);
    await setCounts(1, 'review'); assert.equal(await authorizeOwnedInitialAutoUltrafixJob(first, f.runtime), true);
    await setCounts(1, 'validate'); assert.equal(await authorizeOwnedInitialAutoUltrafixJob(first, f.runtime), false);
    await setCounts(2, 'review');
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(first, f.runtime), false, 'all-declined previous validation is consumed even though no fix ran');
    const second = validation(2); assert.equal(await authorizeOwnedInitialAutoUltrafixJob(second, f.runtime), true);
    await setCounts(2, 'fix'); assert.equal(await authorizeOwnedInitialAutoUltrafixJob(second, f.runtime), false, 'cannot validate old review after fix');
});

test('a stranded first review rearmed under a new epoch keeps its original receipt and exact head gate', async () => {
    const f = fixture(); await autoUltrafixOnOpen(f.params);
    const state = await f.get(); assert.ok(state);
    const nextEpoch = await invalidateUltrafixAutomaticWork(f.runtime.redisClient, 'org', 'repo', 12);
    state.state.workEpoch = nextEpoch; await f.redis.set('ultrafix:state:org:repo:12', JSON.stringify(state.state));
    const rearmed = { id: 'new-physical-id', data: { ...f.job.data, ultrafixMeta: { workEpoch: nextEpoch, autoOpenReceiptId: firstJob, autoOpenStepId: stepId('review', nextEpoch, 1) } } };
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(f.job, f.runtime), false, 'old epoch rejected');
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(rearmed, f.runtime), true);
    pull.head.sha = 'c'.repeat(40);
    assert.equal(await authorizeOwnedInitialAutoUltrafixJob(rearmed, f.runtime), false, 'rearm cannot exchange the exact original head');
    assert.equal((await f.get())?.state.completionStatus, 'failed');
});
