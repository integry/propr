import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import type { Job } from 'bullmq';
import type { CommentJobData, UnprocessedComment } from '@propr/core';
import * as wakeHelpers from '../packages/core/src/queue/automaticCiCooldownWake.js';
import { resolveAutomaticCiHead } from '../packages/core/src/webhook/automaticCiFollowupEvidence.js';
import type { AutomaticCiSpoolSchedule, AutomaticCiSpoolScope } from '../packages/core/src/webhook/automaticCiCooldownSpool.js';

type Queued = { id: string; name: string; data: CommentJobData; getState: () => Promise<'delayed'>; remove: () => Promise<void> };
const jobs = new Map<string, Queued>();
const scores = new Map<string, string>();
const order: string[] = [];
const publications: { scope: AutomaticCiSpoolScope; schedule: AutomaticCiSpoolSchedule; proof: wakeHelpers.AutomaticCiWakeProof; headSha: string }[] = [];
const delayedKey = 'fixture:issues:delayed';
const queue = {
    keys: { delayed: delayedKey },
    client: Promise.resolve({ eval: async () => [], get: async () => null, zscore: async (key: string, id: string) => {
        assert.equal(key, delayedKey);
        return scores.get(id) ?? null;
    } }),
    getJob: async (id: string) => jobs.get(id),
    add: async (name: string, data: CommentJobData, {jobId, delay}: {jobId: string; delay: number}) => {
        order.push(data.automaticCiCooldown?.role ?? 'ordinary');
        if (jobs.has(jobId)) return { ...jobs.get(jobId)!, data }; // BullMQ may reflect attempted data.
        const job = { id: jobId, name, data: structuredClone(data), getState: async () => 'delayed' as const,
            remove: async () => { jobs.delete(jobId); scores.delete(jobId); } };
        jobs.set(jobId, job);
        if (!hideFallback || data.automaticCiCooldown?.role !== 'fallback') scores.set(jobId, String((Date.now() + delay) * 4096 + 7));
        return job;
    },
};
let hideFallback = false;
let publishFailure = false;
const name = 'processPullRequestComment';
const headSha = 'b'.repeat(40);

await mock.module('@propr/core', { namedExports: {
    ...wakeHelpers, resolveAutomaticCiHead, TaskStates: { CANCELLED: 'cancelled' }, issueQueue: queue, getIssueQueue: async () => queue, AutomaticCiCooldownSpool: class {},
    publishAutomaticCiCooldownIngress: async (_r: unknown, _s: unknown, scope: AutomaticCiSpoolScope,
        schedule: AutomaticCiSpoolSchedule, proof: wakeHelpers.AutomaticCiWakeProof, headSha: string) => {
        if (publishFailure) throw new Error('injected Redis loss');
        publications.push({ scope, schedule, proof, headSha });
        return true;
    },
} });
const { schedulePRCommentUsageLimitRetry } = await import('../src/jobs/prCommentUsageLimitRecovery.js');

const featureFlag = 'PROPR_INTERNAL_AUTOMATIC_CI_COOLDOWN';
const previous = process.env[featureFlag];
afterEach(() => {
    if (previous === undefined) delete process.env[featureFlag]; else process.env[featureFlag] = previous;
    hideFallback = false;
    publishFailure = false;
    jobs.clear(); scores.clear(); order.length = 0; publications.length = 0;
});

const route = { repoOwner: 'fixture', repoName: 'project', pullRequestNumber: 23, branchName: 'feature/sub',
    llm: 'claude-test', reasoningLevel: 'high' as const };
const report: UnprocessedComment = { id: 128, body: 'Synthetic authorized report', type: 'issue', author: 'propr-fixture[bot]', automaticCiReport: {
    scope: { owner: route.repoOwner, repo: route.repoName, prNumber: route.pullRequestNumber }, commentId: 128, authorId: 21,
    revision: 'a'.repeat(64), updatedAt: 12_345, origin: 'propr-app', headSha,
} };

async function schedule(comments = [report], overrides: Partial<CommentJobData> = {},
    proveHead = async (): Promise<string | undefined> => headSha, effectiveModel: string | null = route.llm) {
    const source = { name, id: 'source', data: { ...route, correlationId: 'original', comments, ...overrides } } as Job<CommentJobData>;
    let register: (() => Promise<boolean>) | undefined;
    const id = await schedulePRCommentUsageLimitRetry(source, comments, 'retry-fixture', { delay: 90_000, effectiveModel, proveHead, offerRegistration: start => { register = start; } });
    return { id, register };
}

test('disabled and mixed/unbound reports preserve the ordinary retry and expose no registration', async () => {
    delete process.env[featureFlag];
    assert.equal((await schedule()).register, undefined);
    assert.deepEqual(order, ['ordinary']);
    jobs.clear(); scores.clear(); order.length = 0;
    process.env[featureFlag] = '1';
    assert.equal((await schedule([report, { id: 129, type: 'issue', body: 'Other follow-up', author: 'member' }])).register, undefined);
    assert.equal((await schedule([{ ...report, ciRequestOrigin: 'explicit_api' }])).register, undefined);
    assert.equal((await schedule([report], { commandMode: 'fix' })).register, undefined);
    assert.equal((await schedule([report], { branchName: 'different' , pullRequestNumber: 24 })).register, undefined);
    assert.equal((await schedule([report], { claimedPendingComments: [{ id: 130, type: 'issue', body: 'Separate held work', author: 'member' }] })).register, undefined);
    assert.deepEqual(order, ['ordinary', 'ordinary', 'ordinary', 'ordinary', 'ordinary']);
    assert.equal(publications.length, 0);
});

test('oversize would-be primary originals use the ordinary retry without staging a fallback', async () => {
    process.env[featureFlag] = '1';
    const originals = Array.from({ length: 33 }, (_, i) => ({
        ...report, id: report.id + i,
        automaticCiReport: { ...report.automaticCiReport!, commentId: report.id + i },
    }));
    const countResult = await schedule(originals);
    assert.equal(countResult.register, undefined);
    assert.equal(jobs.get(countResult.id)?.data.comments?.length, 33);
    const evidence = report.automaticCiReport!;
    assert.equal(evidence.origin, 'propr-app');
    const tooLarge = { ...report, automaticCiReport: { ...evidence, receiptKeys: Array.from({ length: 300 }, () => 'f'.repeat(64)) } };
    const fieldResult = await schedule([tooLarge]);
    assert.equal(fieldResult.register, undefined);
    assert.deepEqual(order, ['ordinary', 'ordinary']);
    assert.equal(publications.length, 0);
});

test('proves empty fallback before full primary, yet publishes nothing until authoritative activation', async () => {
    process.env[featureFlag] = '1';
    const { id, register } = await schedule();
    assert.deepEqual(order, ['fallback', 'primary']);
    const primary = jobs.get(id)!;
    const marker = primary.data.automaticCiCooldown!;
    const fallback = jobs.get(marker.fallbackJobId)!;
    assert.deepEqual(primary.data.comments, [report]);
    assert.deepEqual(primary.data.costBudgetTaskIds, ['source']);
    assert.deepEqual(fallback.data.comments, []);
    assert.deepEqual(fallback.data.costBudgetTaskIds, ['source']);
    assert.equal((marker as typeof marker & { expectedHeadSha: string }).expectedHeadSha, headSha);
    assert.equal(publications.length, 0, 'crash/Stop before scheduled checkpoint leaves overlay unregistered');
    assert.equal(await register?.(), true);
    assert.deepEqual(publications[0].schedule, { primaryJobId: id, fallbackJobId: marker.fallbackJobId,
        wakeAt: Math.floor(Number(scores.get(id)) / 4096) });
    assert.equal(publications[0].headSha, headSha);
    assert.deepEqual(publications[0].proof, { delayedKey, primaryScore: scores.get(id), fallbackScore: scores.get(marker.fallbackJobId) });
});

test('missing fallback delayed score degrades to exactly one normal owner without offering intake', async () => {
    process.env[featureFlag] = '1';
    hideFallback = true;
    const { id, register } = await schedule();
    assert.deepEqual(order, ['fallback', 'ordinary']);
    assert.equal(register, undefined);
    assert.equal(jobs.get(id)?.data.automaticCiCooldown, undefined);
    assert.equal(publications.length, 0);
});

test('will not register if the durable role, exact route/delayed score, or index changed', async () => {
    process.env[featureFlag] = '1';
    const { id, register } = await schedule();
    const primary = jobs.get(id)!;
    const fallback = jobs.get(primary.data.automaticCiCooldown!.fallbackJobId)!;
    fallback.data.reasoningLevel = 'low';
    assert.equal(await register?.(), false);
    fallback.data.reasoningLevel = primary.data.reasoningLevel;
    const originalMarker = fallback.data.automaticCiCooldown!;
    const driftedMarker = { ...originalMarker, expectedHeadSha: 'c'.repeat(40) };
    fallback.data.automaticCiCooldown = driftedMarker;
    assert.equal(await register?.(), false);
    fallback.data.automaticCiCooldown = originalMarker;
    const score = scores.get(fallback.id)!;
    scores.delete(fallback.id);
    assert.equal(await register?.(), false);
    scores.set(fallback.id, score);
    publishFailure = true;
    assert.equal(await register?.(), false);
    assert.deepEqual(primary.data.comments, [report], 'partial activation must not drop or replace original retry');
    assert.equal(jobs.size, 2);
    assert.deepEqual(publications, []);
});

test('a failed ownership checkpoint or source Stop cannot publish an already prepared collector', async () => {
    const { settleAutomaticCiRetryActivation } = await import('../src/jobs/prCommentAutomaticCiRetry.js');
    const seen: string[] = [];
    const remove = async () => { seen.push('remove-original'); };
    const register = async () => { seen.push('activate'); return true; };
    await assert.rejects(() => settleAutomaticCiRetryActivation({
        isStopped: async () => false, remove, register,
        confirmHandoff: async () => { seen.push('failed-checkpoint'); throw new Error('lost ownership'); },
    }), /lost ownership/);
    assert.deepEqual(seen, ['failed-checkpoint']);
    seen.length = 0;
    assert.equal(await settleAutomaticCiRetryActivation({ isStopped: async () => true, remove, register,
        confirmHandoff: async () => { seen.push('checkpoint'); },
    }), false);
    assert.deepEqual(seen, ['remove-original']);

    seen.length = 0;
    let stopped = false;
    assert.equal(await settleAutomaticCiRetryActivation({ isStopped: async () => stopped, remove, register,
        confirmHandoff: async () => { stopped = true; seen.push('checkpoint'); },
    }), false);
    assert.deepEqual(seen, ['checkpoint', 'remove-original']);

    stopped = false; seen.length = 0;
    await assert.rejects(() => settleAutomaticCiRetryActivation({ isStopped: async () => stopped, register,
        confirmHandoff: async () => { stopped = true; }, remove: async () => { throw Error('Stop proof could not persist'); },
    }), /Stop proof could not persist/);
    assert.deepEqual(seen, []);
});

test('absence or inconsistency of an authenticated head does not create even a provisional fallback', async () => {
    process.env[featureFlag] = '1';
    assert.equal((await schedule([report], {}, async () => undefined)).register, undefined);
    assert.deepEqual(order, ['ordinary']);
    assert.equal(jobs.size, 1);
    assert.deepEqual(publications, []);
});


test('verifies exact live head for every original source; same-run proof deduplicates and raw text is not authority', async () => {
    process.env[featureFlag] = '1';
    const { verifyOriginalAutomaticCiHead } = await import('../src/jobs/prCommentAutomaticCiRetry.js');
    const source = { ...report, agentAdmissionParentProof: report.body };
    assert.ok((await schedule([source])).register);
    const newerHead = 'c'.repeat(40);
    const sibling: UnprocessedComment = { ...source, id: 129, automaticCiReport: { ...report.automaticCiReport!, commentId: 129 } };
    const newer: UnprocessedComment = { ...sibling, automaticCiReport: {
        origin: 'propr-app', scope: { owner: route.repoOwner, repo: route.repoName, prNumber: route.pullRequestNumber },
        commentId: 129, authorId: 21, revision: 'd'.repeat(64), updatedAt: 12_348, headSha: newerHead,
    } };
    let reads = 0;
    let liveHead = headSha;
    const github = { request: async (method: string, args: Record<string, unknown>) => {
        reads++;
        assert.equal(method, 'GET /repos/{owner}/{repo}/pulls/{pull_number}');
        assert.equal(args.pull_number, route.pullRequestNumber);
        assert.ok((args.request as { signal: AbortSignal }).signal instanceof AbortSignal);
        return { data: { state: 'open', number: route.pullRequestNumber, id: 897, head: { sha: liveHead, ref: route.branchName, repo: { id: 10 } },
            base: { ref: 'main', sha: 'e'.repeat(40), repo: { id: 10, full_name: `${route.repoOwner}/${route.repoName}` } } } };
    } };
    assert.equal(await verifyOriginalAutomaticCiHead([source, sibling], github), headSha);
    assert.equal(reads, 1);
    assert.equal(await verifyOriginalAutomaticCiHead([source, newer], github), undefined);
    assert.equal(reads, 3);
    liveHead = newerHead;
    assert.equal(await verifyOriginalAutomaticCiHead([source], github), undefined);
    assert.equal(await verifyOriginalAutomaticCiHead([source], { request: async () => { throw Error('fixture unavailable'); } }), undefined);
});


test('a different or unknown effective model leaves the existing retry untouched and does not probe head', async () => {
    process.env[featureFlag] = '1';
    let probes = 0;
    const proveHead = async (): Promise<string> => { probes++; return headSha; };
    for (const effectiveModel of ['different-live-label', null]) {
        const { id, register } = await schedule([report], {}, proveHead, effectiveModel);
        assert.equal(register, undefined);
        assert.equal(jobs.get(id)?.data.llm, route.llm);
        assert.equal(jobs.get(id)?.data.automaticCiCooldown, undefined);
        assert.deepEqual(jobs.get(id)?.data.comments, [report]);
    }
    assert.deepEqual(order, ['ordinary', 'ordinary']);
    assert.equal(probes, 0);
    assert.deepEqual(publications, []);
});


test('locked or missing staged retry needs exact durable withdrawal after a confirmed Stop', async () => {
    process.env[featureFlag] = '1';
    const { withdrawStoppedAutomaticCiRetry } = await import('../src/jobs/prCommentAutomaticCiRetry.js');
    const { id } = await schedule();
    const primary = jobs.get(id)!;
    const { correlationId } = primary.data;
    const source = { name, id: 'source', data: primary.data } as Job<CommentJobData>;
    const issueRef = { number: route.pullRequestNumber, repoOwner: route.repoOwner, repoName: route.repoName };
    const writes: string[] = [];
    let sourceStopped = true;
    let validCancellation = true;
    const states = {
        getTaskState: async (taskId: string) => ({ taskId, correlationId, issueRef, state: sourceStopped ? 'cancelled' : 'processing', terminalReason: 'cancelled_by_user' }),
        createTaskStateIfAbsent: async (taskId: string, ref: typeof issueRef, correlation: string, jobId: string) => {
            assert.equal(taskId, id); assert.equal(jobId, id); assert.equal(correlation, correlationId); assert.equal(ref.number, issueRef.number);
            writes.push('create-exact');
            return { taskId, correlationId, issueRef, state: 'pending' };
        },
        markTaskCancelled: async (taskId: string, _by: string, metadata: { terminalReason: string; withdrawnQueuedRetry: boolean }) => {
            assert.equal(taskId, id); assert.equal(metadata.terminalReason, 'cancelled_by_user'); assert.equal(metadata.withdrawnQueuedRetry, true);
            writes.push('withdraw-exact');
            return { taskId, correlationId, issueRef, state: validCancellation ? 'cancelled' : 'processing' };
        },
    } as never;
    primary.remove = async () => { throw Error('worker has promoted the job'); };
    await withdrawStoppedAutomaticCiRetry(source, id, states);
    assert.deepEqual(writes.splice(0), ['create-exact', 'withdraw-exact']);
    jobs.delete(id);
    await withdrawStoppedAutomaticCiRetry(source, id, states);
    assert.deepEqual(writes.splice(0), ['create-exact', 'withdraw-exact']);
    validCancellation = false;
    await assert.rejects(() => withdrawStoppedAutomaticCiRetry(source, id, states), /Could not durably withdraw/);
    writes.length = 0;
    sourceStopped = false;
    await assert.rejects(() => withdrawStoppedAutomaticCiRetry(source, id, states), /Could not verify the stopped/);
    assert.deepEqual(writes, []);
});
