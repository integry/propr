import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import knex from 'knex';
import { DotAgentQueue, type DotAgentWork } from '../src/agents/dot/DotAgentQueue.js';
import { createDotPlanSnapshot } from '../src/services/taskPlanning/dotPlanWorkspace.js';
import { down, up } from '../src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addPlanWorkspace } from '../src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addMergeSnapshot } from '../src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addSubagentDefaults } from '../src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { up as addReviewWindow, down as dropReviewWindow } from '../src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { up as addStartAck } from '../src/db/migrations/20261219000000_add_dot_implementation_start_ack.js';

const NOW = 1_798_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BASE = '9'.repeat(40);
const REPO = 'example/widgets';

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'dot-agent-queue-'));
    const filename = join(dir, 'queue.sqlite');
    const config = { client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true };
    const coordinatorDb = knex(config);
    const workerDb = knex(config);
    t.after(async () => {
        await Promise.all([coordinatorDb.destroy(), workerDb.destroy()]);
        await rm(dir, { recursive: true, force: true });
    });
    await up(coordinatorDb);
    await addPlanWorkspace(coordinatorDb);
    await addMergeSnapshot(coordinatorDb);
    await addSubagentDefaults(coordinatorDb);
    await addReviewWindow(coordinatorDb);
    let time = NOW;
    const advance = (delta: number) => { time += delta; };
    const coax = new DotAgentQueue(coordinatorDb, () => time);
    const worker = new DotAgentQueue(workerDb, () => time);
    const make = (id: string, override: Partial<DotAgentWork> = {}): DotAgentWork => ({
        id, repository: REPO, kind: 'execute', baseSha: BASE, prompt: 'Update the widget label', model: 'dot', expiresAt: time + 30 * MINUTE, ...override,
    });
    return { coordinatorDb, coax, worker, advance, make };
}

test('durable cross-connection claim is atomic, scoped and oldest first', async t => {
    const { coordinatorDb, coax, worker, advance, make } = await fixture(t);
    const older = make('older', { repository: 'Example/Widgets', taskId: 'owner/task-363', issueNumber: 42, prNumber: 15, responseFormat: 'json' });
    await coax.enqueue(older);
    await coax.enqueue({ ...older, repository: REPO });
    await assert.rejects(coax.enqueue({ ...older, prNumber: 16 }), /already in use/);
    await assert.rejects(coax.enqueue({ ...older, prompt: 'Another prompt' }), /already in use/);
    await coax.enqueue(make('other', { repository: 'example/widgets-other' }));
    advance(1);
    await coax.enqueue(make('newer'));
    const [a, b, empty] = await Promise.all([
        worker.claim('EXAMPLE/WIDGETS', 'dot-a'),
        coax.claim(REPO, 'dot-b'),
        worker.claim(REPO, 'dot-c'),
    ]);
    assert.ok(a && b);
    assert.deepEqual([a.id, b.id].sort(), ['newer', 'older']);
    assert.equal(empty, null);
    const selected = a.id === older.id ? a : b;
    assert.equal(selected.repository, REPO);
    assert.equal(selected.taskId, older.taskId);
    assert.equal(selected.issueNumber, older.issueNumber);
    assert.equal(selected.prNumber, older.prNumber);
    assert.equal(selected.responseFormat, older.responseFormat);
    assert.match(selected.lease, /^[0-9a-f]{64}$/);
    const row = await coordinatorDb('dot_agent_work').where({ id: older.id }).first();
    assert.notEqual(row.lease_hash, selected.lease);
    assert.equal(JSON.stringify(await coax.read(older.id)).includes(selected.lease), false);
    assert.equal((await worker.claim('example/widgets-other', 'dot-c'))?.id, 'other');
});

test('optional subagent defaults are bounded, immutable, and retained across coordinator/worker connections', async t => {
    const { coordinatorDb, coax, worker, make } = await fixture(t);
    const prefs = { model: 'future-worker-model.2', reasoningEffort: 'xhigh' } as const;
    const work = make('configured', { dotSubagentDefaults: prefs });
    await coax.enqueue(work);
    await coax.enqueue({ ...work, dotSubagentDefaults: { reasoningEffort: 'xhigh', model: ' future-worker-model.2 ' } });
    await assert.rejects(coax.enqueue({ ...work, dotSubagentDefaults: { ...prefs, reasoningEffort: 'low' } }), /already in use/);
    const claim = await worker.claim(REPO, 'test-worker');
    assert.deepEqual(claim?.dotSubagentDefaults, prefs);
    assert.equal(claim?.model, work.model);
    assert.deepEqual((await coax.read(work.id))?.dotSubagentDefaults, prefs);

    const legacy = make('legacy');
    await coax.enqueue(legacy);
    await coax.enqueue({ ...legacy, dotSubagentDefaults: {} });
    const old = await worker.claim(REPO, 'old-worker');
    assert.ok(old && !('dotSubagentDefaults' in old));
    await assert.rejects(coax.enqueue(make('bad', { dotSubagentDefaults: { model: 'https://not-a-model.invalid' } })), /lowercase model identifier/);
    assert.equal(await coordinatorDb('dot_agent_work').where({ id: 'bad' }).first(), undefined);
});

test('an expired lease cannot operate; same holder reclaims with a new fence', async t => {
    const { coax, worker, advance, make } = await fixture(t);
    const { id } = make('resuming');
    await coax.enqueue(make(id, { expiresAt: NOW + 8 * MINUTE }));
    const first = await worker.claim(REPO, 'persistent-dot');
    assert.ok(first);
    advance(3 * MINUTE);
    assert.equal(await worker.heartbeat(REPO, 'persistent-dot', id, first.lease), NOW + 8 * MINUTE);
    assert.equal(await worker.heartbeat(REPO, 'same-prefix', id, first.lease), null);
    assert.equal(await worker.heartbeat('example/other', 'persistent-dot', id, first.lease), null);
    assert.equal(await coax.complete(REPO, 'same-prefix', id, first.lease, { status: 'succeeded', summary: 'Wrong holder' }), false);
    assert.equal(await coax.complete('example/other', 'persistent-dot', id, first.lease, { status: 'succeeded', summary: 'Wrong repo' }), false);
    advance(5 * MINUTE);
    assert.equal(await worker.heartbeat(REPO, 'persistent-dot', id, first.lease), null);
    assert.equal(await worker.claim(REPO, 'persistent-dot'), null);
    assert.equal((await coax.read(id))?.state, 'expired');

    await coax.enqueue(make('retry'));
    const before = await worker.claim(REPO, 'persistent-dot');
    assert.ok(before);
    assert.equal(await worker.progress(REPO, 'persistent-dot', before.id, before.lease, { stage: 'inspecting', message: 'Attempt 1' }), true);
    advance(5 * MINUTE);
    const after = await worker.claim(REPO, 'persistent-dot');
    assert.ok(after);
    assert.equal(after.id, before.id);
    assert.notEqual(after.lease, before.lease);
    assert.equal((await coax.read(after.id))?.attempts, 2);
    assert.deepEqual((await coax.read(after.id))?.progress, []);
    assert.equal(await worker.progress(REPO, 'persistent-dot', before.id, before.lease, { stage: 'inspecting', message: 'Stale write' }), false);
    assert.equal(await worker.complete(REPO, 'persistent-dot', before.id, before.lease, { status: 'succeeded', summary: 'Stale' }), false);
    assert.equal(await worker.complete(REPO, 'persistent-dot', after.id, after.lease, { status: 'succeeded', summary: 'Current' }), true);
});

test('progress is bounded, completion is single-winner and cannot be replayed', async t => {
    const { coax, worker, make } = await fixture(t);
    await coax.enqueue(make('one'));
    const job = await worker.claim(REPO, 'dot');
    assert.ok(job);
    const message = { stage: 'testing', message: 'Widget test passed' } as const;
    for (let i = 0; i < 64; i += 1) assert.equal(await worker.progress(REPO, 'dot', job.id, job.lease, message), true);
    assert.equal(await worker.progress(REPO, 'dot', job.id, job.lease, message), false);
    await assert.rejects(worker.progress(REPO, 'dot', job.id, job.lease, { ...message, message: '𐍈'.repeat(513) }), /Invalid Dot work progress/);
    const first = { status: 'succeeded', summary: 'Widget label updated', patch: 'a synthetic patch' } as const;
    const second = { status: 'failed', summary: 'Unexpected failure' } as const;
    const [accepted1, accepted2] = await Promise.all([
        worker.complete(REPO, 'dot', job.id, job.lease, first),
        coax.complete(REPO, 'dot', job.id, job.lease, second),
    ]);
    assert.notEqual(accepted1, accepted2);
    assert.equal(await worker.complete(REPO, 'dot', job.id, job.lease, first), false);
    assert.equal(await worker.heartbeat(REPO, 'dot', job.id, job.lease), null);
    assert.equal(await coax.cancel(job.id), false);
    const saved = await coax.read(job.id);
    assert.equal(saved?.state, 'completed');
    assert.equal(saved?.resultStatus, accepted1 ? 'succeeded' : 'failed');
    assert.deepEqual(saved?.result, accepted1 ? first : second);
    assert.deepEqual(saved?.progress[0], { ...message, at: NOW });
    assert.equal(saved?.progress.length, 64);
});

test('read-only work and unpinned execution cannot submit patches; cancel fences immediately', async t => {
    const { coax, worker, advance, make } = await fixture(t);
    await assert.rejects(coax.enqueue(make('wrong-repo', { repository: 'example/../other' })), /repository/);
    await assert.rejects(coax.enqueue(make('wrong-number', { prNumber: -1 })), /reference/);
    await assert.rejects(coax.enqueue(make('expired', { expiresAt: NOW })), /past/);
    await assert.rejects(coax.enqueue(make('too-big', { prompt: '\\'.repeat(48 * 1024) })), /Invalid Dot work prompt/);
    for (const [id, override] of [
        ['read-only', { kind: 'analyze' }],
        ['no-base', { baseSha: undefined }],
    ] as const) {
        await coax.enqueue(make(id, override));
        const job = await worker.claim(REPO, 'dot');
        assert.ok(job && job.id === id);
        await assert.rejects(worker.complete(REPO, 'dot', id, job.lease, { status: 'failed', summary: 'Failed', patch: 'patch' }), /Failed Dot work/);
        assert.equal(await worker.complete(REPO, 'dot', id, job.lease, { status: 'succeeded', summary: 'Patch result', patch: 'patch' }), false);
        assert.equal(await worker.complete(REPO, 'dot', id, job.lease, { status: 'succeeded', summary: 'Text result' }), true);
    }
    await coax.enqueue(make('cancel'));
    const claimed = await worker.claim(REPO, 'dot');
    assert.ok(claimed);
    assert.equal(await coax.cancel('cancel'), true);
    assert.equal(await worker.complete(REPO, 'dot', 'cancel', claimed.lease, { status: 'succeeded', summary: 'Too late' }), false);
    advance(20 * MINUTE);
    assert.equal(await worker.claim(REPO, 'dot'), null);
    assert.equal((await coax.read('cancel'))?.state, 'cancelled');
});

test('new work scrubs old payloads while retaining status and provenance', async t => {
    const { coax, worker, advance, make, coordinatorDb } = await fixture(t);
    await coax.enqueue(make('finished', { prNumber: 12, dotSubagentDefaults: { reasoningEffort: 'high' } }));
    const work = await worker.claim(REPO, 'dot');
    assert.ok(work);
    await worker.progress(REPO, 'dot', work.id, work.lease, { stage: 'reporting', message: 'Synthetic progress' });
    await worker.complete(REPO, 'dot', work.id, work.lease, { status: 'succeeded', summary: 'Synthetic private result', patch: 'Synthetic private patch' });
    await coax.enqueue(make('expired', { expiresAt: NOW + MINUTE }));
    advance(DAY);
    await coax.enqueue(make('later'));
    const after = await coax.read('finished');
    assert.equal(after?.prompt, '');
    assert.equal(after?.dotSubagentDefaults, undefined);
    assert.equal(after?.result, null);
    assert.equal(after?.resultStatus, 'succeeded');
    assert.equal(after?.payloadPurged, true);
    assert.deepEqual(after?.progress, []);
    assert.equal(after?.prNumber, 12);
    assert.equal(after?.baseSha, BASE);
    assert.equal((await coax.read('expired'))?.payloadPurged, false);
    advance(MINUTE);
    await coax.enqueue(make('later-still'));
    assert.equal((await coax.read('expired'))?.state, 'expired');
    assert.equal((await coax.read('expired'))?.prompt, '');
    assert.equal((await coax.read('later'))?.payloadPurged, false);
    await down(coordinatorDb);
    assert.equal(await coordinatorDb.schema.hasTable('dot_agent_work'), false);
});

test('plan work is opt-in and its result is fenced to the assigned scratch digest', async t => {
    const { coax, worker, advance, make } = await fixture(t);
    const planWorkspace = createDotPlanSnapshot({ kind: 'generate' }, 'Update the widget label');
    const planResult = { inputDigest: planWorkspace.inputDigest, files: [{ path: 'tasks/001.json', text: '{}' }] };
    await coax.enqueue(make('plan', { kind: 'plan', baseSha: undefined, planWorkspace }));
    await coax.enqueue(make('ordinary'));
    const ordinary = await worker.claim(REPO, 'legacy');
    assert.equal(ordinary?.id, 'ordinary');
    assert.equal(await worker.complete(REPO, 'legacy', ordinary.id, ordinary.lease, { status: 'succeeded', summary: 'Ordinary task done.' }), true);
    assert.equal(await worker.claim(REPO, 'legacy'), null);
    const first = await worker.claim(REPO, 'planner', true);
    assert.ok(first);
    assert.deepEqual(first.planWorkspace, planWorkspace);
    assert.equal(first.baseSha, undefined);
    const outcome = { status: 'succeeded' as const, summary: 'Plan ready.', planResult };
    assert.equal(await worker.complete(REPO, 'planner', first.id, first.lease, { ...outcome, planResult: undefined }), false);
    assert.equal(await worker.complete(REPO, 'planner', first.id, first.lease, { ...outcome, planResult: { ...planResult, inputDigest: 'a'.repeat(64) } }), false);
    advance(5 * MINUTE);
    const replacement = await worker.claim(REPO, 'planner', true);
    assert.equal(replacement?.id, first.id);
    assert.equal(await worker.complete(REPO, 'planner', first.id, first.lease, outcome), false);
    assert.equal(await worker.complete(REPO, 'planner', replacement.id, replacement.lease, outcome), true);
    assert.deepEqual((await coax.read(first.id))?.result, outcome);
    advance(DAY + 1);
    await coax.enqueue(make('fresh'));
    assert.equal((await coax.read(first.id))?.planWorkspace, undefined);
});

test('merge claims require an independent opt-in; sets and receipts are lane-specific', async t => {
    const { coax, worker, make } = await fixture(t);
    const snapshotId = 'c'.repeat(64);
    const mergeSnapshot = {
        snapshotId, previousHeadSha: BASE, baseCommit: 'a'.repeat(40),
        files: [{ path: 'notes.txt', base: null, ours: 'ours', theirs: 'theirs', marked: 'markers' }],
    };
    await coax.enqueue(make('merge', { kind: 'merge', baseSha: undefined, prNumber: 52, mergeSnapshot }));
    assert.equal(await worker.claim(REPO, 'older'), null);
    assert.equal(await worker.claim(REPO, 'plan-only', true), null);
    const assignment = await worker.claim(REPO, 'merge-worker', false, true);
    assert.equal(assignment?.kind, 'merge');
    assert.deepEqual(assignment?.mergeSnapshot, mergeSnapshot);
    const mergeResult = { snapshotId, files: [{ path: 'notes.txt', text: 'result' }] };
    assert.equal(await worker.complete(REPO, 'merge-worker', 'merge', assignment!.lease, { status: 'succeeded', summary: 'Missing result' }), false);
    assert.equal(await worker.complete(REPO, 'merge-worker', 'merge', assignment!.lease, { status: 'succeeded', summary: 'Correct', mergeResult }), true);
    assert.deepEqual((await coax.read('merge'))?.result?.mergeResult, mergeResult);
    await coax.enqueue(make('plain'));
    const ordinary = await worker.claim(REPO, 'merge-worker', false, true);
    assert.ok(ordinary);
    assert.equal(await worker.complete(REPO, 'merge-worker', 'plain', ordinary.lease, { status: 'succeeded', summary: 'Wrong type', mergeResult }), false);
});

const scheduledReview = (id: string) => ({ id, repository: REPO, kind: 'analyze' as const, model: 'dot', prompt: 'Review this pinned commit',
    responseFormat: 'text' as const, prNumber: 17, baseSha: BASE, reviewResultTimeoutMs: 30 * MINUTE });

test('a Dot review waits for the 30-minute poll, then gets one result budget and bounded five-minute leases', async t => {
    const { coax, worker, advance, coordinatorDb } = await fixture(t);
    const work = scheduledReview('late-claim');
    await coax.enqueue(work);
    assert.equal((await coax.read(work.id))?.state, 'pending');
    assert.equal((await coax.read(work.id))?.expiresAt, NOW + 45 * MINUTE);
    const previousReleaseCandidate = await coordinatorDb('dot_agent_work').whereIn('state', ['pending', 'leased']).first();
    assert.equal(previousReleaseCandidate, undefined, 'old binaries cannot take an unacknowledged scheduled work item');
    advance(30 * MINUTE + 1);
    await coax.enqueue(work);
    assert.equal((await coax.read(work.id))?.expiresAt, NOW + 45 * MINUTE, 'duplicate enqueue cannot rearm the claim deadline');
    await assert.rejects(coax.enqueue({ ...work, reviewResultTimeoutMs: MINUTE }), /already in use/);
    const [first, competing] = await Promise.all([worker.claim(REPO, 'one', { reviewsOnly: true }), coax.claim(REPO, 'two', { reviewsOnly: true })]);
    const owned = first ?? competing;
    const holder = first ? 'one' : 'two';
    assert.ok(owned && !(first && competing));
    assert.equal(owned.expiresAt, NOW + 60 * MINUTE + 1);
    assert.equal(owned.leaseExpiresAt, NOW + 35 * MINUTE + 1);
    advance(5 * MINUTE);
    assert.equal(await worker.heartbeat(REPO, holder, work.id, owned.lease), null);
    const replacement = await worker.claim(REPO, 'replacement', { reviewsOnly: true });
    assert.ok(replacement && replacement.lease !== owned.lease);
    assert.equal(replacement.expiresAt, owned.expiresAt, 'reclaim cannot rearm the execution deadline');
    assert.equal(await worker.complete(REPO, holder, work.id, owned.lease, { status: 'succeeded', summary: 'Stale' }), false);
    for (let index = 1; index <= 6; index += 1) {
        advance(4 * MINUTE);
        assert.equal(await worker.heartbeat(REPO, 'replacement', work.id, replacement.lease), Math.min(owned.expiresAt, NOW + (40 + 4 * index) * MINUTE + 1));
    }
    advance(MINUTE);
    assert.equal(await worker.complete(REPO, 'replacement', work.id, replacement.lease, { status: 'succeeded', summary: 'Too late' }), false);
    assert.equal((await coax.read(work.id))?.state, 'expired');
    assert.equal(await worker.claim(REPO, 'another', { reviewsOnly: true }), null);
});

test('review-only filters before leasing and retains legacy timing and rollback compatibility', async t => {
    const { coax, worker, advance, make, coordinatorDb } = await fixture(t);
    const maybeReview = make('legacy-analysis', { kind: 'analyze', prNumber: 17, responseFormat: 'text' });
    await coax.enqueue(maybeReview);
    await coax.enqueue(make('unrelated-implementation'));
    await coax.enqueue({ ...scheduledReview('other-repository'), repository: 'example/out-of-scope' });
    await coax.enqueue(scheduledReview('eligible-review'));
    const review = await worker.claimFrom([REPO, 'example/another'], 'scheduled', { reviewsOnly: true, includePlanning: true, includeMergeConflicts: true });
    assert.equal(review?.id, 'eligible-review');
    assert.equal((await coax.read('legacy-analysis'))?.attempts, 0);
    assert.equal((await coax.read('unrelated-implementation'))?.attempts, 0);
    assert.equal((await worker.claim(REPO, 'old-general-worker'))?.expiresAt, maybeReview.expiresAt);
    advance(45 * MINUTE);
    assert.equal((await coax.read('other-repository'))?.state, 'expired');
    assert.equal(await worker.claim('example/out-of-scope', 'scheduled', { reviewsOnly: true }), null);

    await coax.enqueue(scheduledReview('awaiting-rollback'));
    await dropReviewWindow(coordinatorDb);
    assert.equal((await coax.read('awaiting-rollback'))?.state, 'cancelled');
    assert.equal(await worker.supportsScheduledReviews(), false);
    await assert.rejects(worker.claim(REPO, 'scheduled', { reviewsOnly: true }), /not available/);
    await coax.enqueue(make('legacy-after-rollback'));
    assert.equal((await worker.claim(REPO, 'general'))?.id, 'legacy-after-rollback');
});

function correlatedReview(id: string, key: string, isCurrent: () => boolean = () => true) {
    return { ...scheduledReview(id), reviewOwner: { key: key.repeat(64), async assertCurrent() {
        if (!isCurrent()) throw new Error('stale upstream owner');
    } } };
}

test('owner-proven retry replaces orphaned work in place in the queue without renewing its original first-claim deadline', async t => {
    const { coax, worker, advance } = await fixture(t);
    let oldCoordinatorOwnsPR = true;
    const original = correlatedReview('lost-coordinator', '1', () => oldCoordinatorOwnsPR);
    await coax.enqueue(original);
    await coax.enqueue(correlatedReview('different-reviewer', '2'));
    await coax.enqueue({ ...correlatedReview('different-pr', '1'), prNumber: 18 });
    advance(10 * MINUTE);
    oldCoordinatorOwnsPR = false;
    const retry = { ...correlatedReview('retry', '1'), baseSha: '8'.repeat(40), taskId: 'replacement-bullmq-task' };
    await worker.enqueue(retry);
    await assert.rejects(coax.enqueue({ ...original, id: 'late-stale-admission' }), /stale upstream owner/);
    await coax.enqueue(original); // Delayed replay of original ID is only an idempotent no-op.
    assert.equal(await coax.cancel(original.id), false, 'late finally cannot cancel the replacement');
    assert.equal((await coax.read(original.id))?.state, 'cancelled');
    assert.equal((await coax.read('different-reviewer'))?.state, 'pending');
    assert.equal((await coax.read('different-pr'))?.state, 'pending');
    assert.equal((await coax.read(retry.id))?.expiresAt, NOW + 45 * MINUTE);
    advance(20 * MINUTE);
    const selected = await worker.claim(REPO, 'scheduled-worker', { reviewsOnly: true });
    assert.notEqual(selected?.id, original.id, 'scheduled polling must never consume the crash orphan');
    // All three had equal initial admission time, so check the successor without relying on the tie-break.
    const assignments = [selected, await worker.claim(REPO, 'scheduled-worker', { reviewsOnly: true }),
        await worker.claim(REPO, 'scheduled-worker', { reviewsOnly: true })];
    const next = assignments.find(item => item?.id === retry.id);
    assert.ok(next);
    assert.equal(next.baseSha, retry.baseSha);
    assert.equal(next.taskId, retry.taskId);
    assert.equal(next.expiresAt, NOW + 60 * MINUTE);
});

test('retry fences an old lease and cannot restart or extend the original execution budget', async t => {
    const { coax, worker, advance } = await fixture(t);
    const original = correlatedReview('original-review', '3');
    await coax.enqueue(original);
    advance(30 * MINUTE);
    const old = await worker.claim(REPO, 'old-dot', { reviewsOnly: true });
    assert.ok(old);
    advance(MINUTE);
    const successor = { ...correlatedReview('new-review', '3'), baseSha: '8'.repeat(40) };
    await coax.enqueue(successor);
    assert.equal(await worker.heartbeat(REPO, 'old-dot', old.id, old.lease), null);
    assert.equal(await worker.complete(REPO, 'old-dot', old.id, old.lease, { status: 'succeeded', summary: 'Stale head' }), false);
    assert.equal(await coax.cancel(old.id), false);
    const next = await worker.claim(REPO, 'new-dot', { reviewsOnly: true });
    assert.equal(next?.id, successor.id);
    assert.equal(next?.baseSha, successor.baseSha);
    assert.equal(next?.expiresAt, old.expiresAt);
    assert.equal((await coax.read(successor.id))?.attempts, 2);
    advance(29 * MINUTE);
    await worker.enqueue(correlatedReview('too-late', '3'));
    assert.equal((await coax.read('too-late'))?.state, 'expired');
    assert.equal(await worker.claim(REPO, 'scheduled', { reviewsOnly: true }), null);
});

test('unstarted implementation reservations reappear in FIFO order with a new lease', async t => {
    const { coordinatorDb, coax, worker, advance, make } = await fixture(t);
    await addStartAck(coordinatorDb);
    const first = make('start-first');
    await coax.enqueue(first);
    advance(1);
    await coax.enqueue(make('start-second'));
    const lanes = { ackImplementationStart: true };
    const claim = await worker.claim(REPO, 'worker-a', lanes);
    assert.ok(claim?.startRequired);
    assert.equal(claim.id, first.id);
    assert.equal(claim.leaseExpiresAt, NOW + 1 + MINUTE);
    const held = await coordinatorDb('dot_agent_work').where({ id: first.id }).first('lease_hash');
    assert.match(held.lease_hash, /^start-v1:[a-zA-Z0-9_-]{43}$/);
    const inspecting = { stage: 'inspecting', message: 'Started inspecting the assigned change.' } as const;
    assert.equal(await worker.heartbeat(REPO, 'worker-a', first.id, claim.lease), null);
    assert.equal(await worker.checkoutPin(REPO, 'worker-a', first.id, claim.lease), null);
    assert.equal(await worker.complete(REPO, 'worker-a', first.id, claim.lease, { status: 'succeeded', summary: 'Done' }), false);
    assert.equal(await worker.progress(REPO, 'worker-a', first.id, claim.lease, { ...inspecting, stage: 'editing' }), false);
    assert.equal(await worker.progress(REPO, 'different-worker', first.id, claim.lease, inspecting), false);
    assert.equal(await worker.progress('example/other', 'worker-a', first.id, claim.lease, inspecting), false);

    advance(MINUTE);
    assert.equal((await coax.read(first.id))?.state, 'pending');
    assert.equal(await worker.progress(REPO, 'worker-a', first.id, claim.lease, inspecting), false);
    const [again, other] = await Promise.all([worker.claim(REPO, 'worker-a', lanes), coax.claim(REPO, 'worker-b', lanes)]);
    assert.ok(again && other);
    const reclaimed = again.id === first.id ? again : other;
    const owner = again.id === first.id ? 'worker-a' : 'worker-b';
    assert.deepEqual([again.id, other.id].sort(), ['start-first', 'start-second']);
    assert.notEqual(reclaimed.lease, claim.lease);
    assert.equal(reclaimed.expiresAt, first.expiresAt);
    assert.equal(await worker.progress(REPO, 'worker-a', first.id, claim.lease, inspecting), false);
    assert.equal(await worker.progress(REPO, owner, first.id, reclaimed.lease, inspecting), true);
    const active = await coordinatorDb('dot_agent_work').where({ id: first.id }).first('lease_hash');
    assert.equal(active.lease_hash, createHash('sha256').update(reclaimed.lease).digest('hex'));
    assert.equal(await worker.heartbeat(REPO, owner, first.id, reclaimed.lease), NOW + 1 + 6 * MINUTE);
    assert.equal((await worker.checkoutPin(REPO, owner, first.id, reclaimed.lease))?.baseSha, BASE);
    advance(2 * MINUTE);
    assert.deepEqual((await coax.read(first.id))?.progress.map(step => step.stage), ['inspecting']);
    assert.equal(await coax.claim(REPO, 'worker-c', { reviewsOnly: true }), null);
    assert.equal((await coax.claim(REPO, 'worker-c', lanes))?.id, 'start-second', 'a confirmed start is not reclaimed on the short deadline');
    assert.equal(await worker.complete(REPO, owner, first.id, reclaimed.lease, { status: 'succeeded', summary: 'Done' }), true);
    assert.equal((await coax.read(first.id))?.result?.status, 'succeeded');
});

test('implementation start is negotiated without changing legacy, review, Stop, or task deadlines', async t => {
    const { coordinatorDb, coax, worker, advance, make } = await fixture(t);
    const first = make('compat', { expiresAt: NOW + 5_000 });
    await coax.enqueue(first);
    await assert.rejects(worker.claim(REPO, 'new-worker', { ackImplementationStart: true }), /not available/);
    await addStartAck(coordinatorDb);
    const claim = await worker.claim(REPO, 'new-worker', { ackImplementationStart: true });
    assert.ok(claim?.startRequired);
    assert.equal(claim.leaseExpiresAt, first.expiresAt);
    assert.equal(await worker.progress(REPO, 'new-worker', first.id, claim.lease, {
        stage: 'inspecting', message: 'Started inspecting the assigned change.',
    }), true);
    assert.equal(await worker.heartbeat(REPO, 'new-worker', first.id, claim.lease), first.expiresAt);
    advance(5_000);
    assert.equal(await worker.complete(REPO, 'new-worker', first.id, claim.lease, { status: 'succeeded', summary: 'Done' }), false);
    assert.equal((await coax.read(first.id))?.state, 'expired');

    await coax.enqueue(make('legacy'));
    const legacy = await worker.claim(REPO, 'old-worker');
    assert.ok(legacy);
    assert.equal(legacy.startRequired, undefined);
    assert.ok(await worker.heartbeat(REPO, 'old-worker', legacy.id, legacy.lease));

    await coax.enqueue(make('stopped'));
    const stopped = await worker.claim(REPO, 'new-worker', { ackImplementationStart: true });
    assert.ok(stopped?.startRequired);
    assert.equal(await coax.cancel(stopped.id), true);
    advance(MINUTE);
    assert.equal(await worker.claim(REPO, 'new-worker', { ackImplementationStart: true }), null);
    assert.equal((await coax.read(stopped.id))?.state, 'cancelled');

    const { expiresAt: _, ...review } = make('review-no-start', { kind: 'analyze', prNumber: 40, responseFormat: 'text' });
    await coax.enqueue({ ...review, reviewResultTimeoutMs: 20 * MINUTE });
    const readOnly = await worker.claim(REPO, 'reviewer', { reviewsOnly: true, ackImplementationStart: true });
    assert.ok(readOnly?.prReview);
    assert.equal(readOnly.startRequired, undefined);
    assert.ok(await worker.heartbeat(REPO, 'reviewer', readOnly.id, readOnly.lease));
});

test('negotiated execute policy survives separate connections, lease loss and reclaim without an old-server patch path', async t => {
    const { coordinatorDb, coax, worker, advance, make } = await fixture(t);
    const id = 'pinned-implementation';
    const holder = 'dot-a';
    await coax.enqueue(make(id));
    const first = await worker.claim(REPO, holder, { includeImplementationValidation: true });
    assert.ok(first);
    const result = { status: 'succeeded' as const, summary: 'Pass', patch: 'patch-€\n' };
    const reported = {
        version: 1 as const, assignmentId: id, attempt: 1, baseSha: BASE,
        patchSha256: createHash('sha256').update(result.patch).digest('hex'), checks: 'passed' as const, selfReview: 'clear' as const,
    };
    assert.deepEqual(first.implementationValidation, { version: 1, attempt: 1 });
    const row = () => coordinatorDb('dot_agent_work').where({ id });
    const oldDigest = createHash('sha256').update(first.lease).digest('hex');
    // Exactly the previous binary's database predicate. No old-version heartbeat,
    // progress, checkout, or completion can match a negotiated live claim.
    assert.equal(await row().where({ state: 'leased', lease_holder: holder, lease_hash: oldDigest }).first(), undefined);
    assert.deepEqual(await coax.checkoutPin(REPO, holder, id, first.lease), { id, repository: REPO, baseSha: BASE, expiresAt: first.expiresAt });
    assert.equal(await coax.complete(REPO, holder, id, first.lease, result), false);
    assert.equal(await coax.complete(REPO, 'other-holder', id, first.lease, { ...result, implementationValidation: reported }), false);
    assert.equal(await coax.claim(REPO, holder), null, 'legacy polling cannot double-claim a live negotiated lease');
    advance(6 * MINUTE);
    assert.equal(await coax.complete(REPO, holder, id, first.lease, { ...result, implementationValidation: reported }), false);
    const second = await coax.claim(REPO, holder, { includeImplementationValidation: true });
    assert.ok(second);
    assert.deepEqual(second.implementationValidation, { version: 1, attempt: 2 });
    assert.equal(await worker.complete(REPO, holder, id, second.lease, { ...result, implementationValidation: reported }), false);
    assert.equal(await worker.complete(REPO, holder, id, second.lease, result), false);
    assert.equal(await worker.heartbeat(REPO, holder, id, first.lease), null);
    assert.equal(await worker.progress(REPO, holder, id, first.lease, { stage: 'testing', message: 'Too late' }), false);
    assert.equal(await worker.checkoutPin(REPO, holder, id, first.lease), null);
    assert.equal(await worker.complete(REPO, holder, id, first.lease, { ...result, implementationValidation: { ...reported, attempt: 2 } }), false);
    advance(6 * MINUTE);
    const legacy = await worker.claim(REPO, holder);
    assert.ok(legacy);
    assert.equal(legacy.implementationValidation, undefined, 'an expired lease negotiates independently on reclaim');
    assert.equal(await coax.complete(REPO, holder, id, legacy.lease, { ...result, implementationValidation: { ...reported, attempt: 3 } }), false);
    assert.equal(await coax.complete(REPO, holder, id, second.lease, result), false);
    assert.equal(await coax.complete(REPO, holder, id, legacy.lease, result), true);
});

test('active legacy and validated leases ignore stale start metadata', async t => {
    const { coordinatorDb, coax, worker, advance, make } = await fixture(t);
    await addStartAck(coordinatorDb);
    for (const includeImplementationValidation of [false, true]) {
        const id = includeImplementationValidation ? 'validated-active' : 'legacy-active';
        await coax.enqueue(make(id));
        const claim = await worker.claim(REPO, 'dot-worker', { includeImplementationValidation });
        assert.ok(claim);
        assert.equal(claim.startRequired, undefined);
        // Model the additive column containing stale metadata on an ordinary active lease.
        const row = () => coordinatorDb('dot_agent_work').where({ id });
        await row().update({ implementation_start_pending: 1 });
        assert.ok(await coax.heartbeat(REPO, 'dot-worker', id, claim.lease));
        assert.ok(await coax.checkoutPin(REPO, 'dot-worker', id, claim.lease));
        assert.equal(await coax.progress(REPO, 'dot-worker', id, claim.lease, { stage: 'testing', message: 'Checked synthetic work.' }), true);
        advance(5 * MINUTE);
        assert.equal((await coax.read(id))?.state, 'leased', 'ordinary expired leases retain their original status semantics');
        await coax.cancel(id);
    }
});

test('an exact start acknowledgment retry is a no-op even at the progress limit', async t => {
    const { coordinatorDb, coax, worker, advance, make } = await fixture(t);
    await addStartAck(coordinatorDb);
    const id = 'start-replay-at-cap';
    const holder = 'dot-worker';
    await coax.enqueue(make(id));
    const claim = await worker.claim(REPO, holder, { ackImplementationStart: true });
    assert.ok(claim?.startRequired);
    const report = (stage: 'inspecting' | 'editing', message: string) => worker.progress(REPO, holder, id, claim.lease, { stage, message });
    assert.equal(await report('inspecting', 'Starting this task.'), true);
    assert.equal(await report('inspecting', 'Inspecting additional related code.'), true, 'a different inspecting event is normal progress');
    for (let i = 0; i < 62; i++) assert.equal(await report('editing', 'Editing synthetic work.'), true);
    assert.equal(await report('editing', 'A different update would exceed the limit.'), false);
    advance(MINUTE);
    const row = () => coordinatorDb('dot_agent_work').where({ id }).first('lease_hash', 'lease_expires_at', 'progress_json');
    const before = await row();
    assert.equal(await report('inspecting', 'Starting this task.'), true);
    assert.deepEqual(await row(), before);
});
