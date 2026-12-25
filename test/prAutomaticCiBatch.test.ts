import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DelayedError } from 'bullmq';
import type { AutomaticCiCooldownJob, AutomaticCiCooldownSpool, CommentJobData } from '@propr/core';
import {
    activateAutomaticCiBatch, assertAutomaticCiRoute, AutomaticCiRouteChanged, automaticCiBatchHandle, delayAutomaticCiJob,
    inspectAutomaticCiPrimary, isAutomaticCiDeferralError, retainAutomaticCiQuotaDelay,
} from '../src/jobs/prAutomaticCiBatch.js';

const route = { branchName: 'ci-fixture', llm: 'fixture' } as const;
const anchor = { generation: 'generation-1', primaryJobId: 'original-1', fallbackJobId: 'wake-1', expectedHeadSha: '1'.repeat(40), route };
const data: CommentJobData = {
    repoOwner: 'Acme', repoName: 'Synthetic', pullRequestNumber: 14, correlationId: 'correlation-test',
    ...route, comments: [],
};
const make = (role: AutomaticCiCooldownJob['role']) => {
    const id = role === 'primary' ? anchor.primaryJobId : anchor.fallbackJobId;
    const queued = { id, data: { ...data, automaticCiCooldown: { ...anchor, role } } };
    const handle = automaticCiBatchHandle(queued, 'lock:pr:Acme:Synthetic:10', 'worker:current');
    assert.ok(handle);
    return { queued, handle };
};
const row = { id: 2, revision: 3, payload: '{}'};
const report = { id: 2, body: 'fixture report', author: 'app[bot]', type: 'issue' as const };
type Spool = Pick<AutomaticCiCooldownSpool, 'claim' | 'seal' | 'readHandoff' | 'settleHandoff' | 'deferExecution' | 'withdraw'>;
const makeSpool = (change: Partial<Spool> = {}): Spool => ({
    claim: async () => ({ status: 'claimed', fence: 5, version: 6 }),
    seal: async () => ({ status: 'sealed' }),
    readHandoff: async () => ({ status: 'sealed', comments: [row] }),
    settleHandoff: async () => ({ status: 'terminal' }),
    deferExecution: async () => ({ status: 'deferred' }),
    withdraw: async () => ({ status: 'withdrawn' }),
    ...change,
});
const defaults = {
    checkActive: async () => true,
    readPrimary: async () => undefined,
    verify: async () => ({ status: 'current' as const, headSha: 'test-head', comment: report }),
    now: () => 1_000,
};

test('marked work must still match the exact job, route, and ordinary automatic command lane', () => {
    const { queued } = make('primary');
    for (const patch of [{ llm: 'changed-route' }, { reasoningLevel: 'high' }, { branchName: 'wrong-branch' }, { commandMode: 'fix' },
        { llmOverride: 'manual' }, { requestedModels: ['manual'] }, { commandCommentId: 2 }, { agentAdmissionParent: 'parent' }] as const) {
        const candidate = { ...queued, data: { ...queued.data, ...patch,
            ...('requestedModels' in patch ? { requestedModels: ['manual'] } : {}) } } as typeof queued;
        assert.equal(automaticCiBatchHandle(candidate, 'lock', 'token'), undefined);
    }
    assert.equal(automaticCiBatchHandle({ ...queued, id: 'foreign-job' }, 'lock', 'token'), undefined);
    const fallback = make('fallback').queued;
    assert.equal(automaticCiBatchHandle({ ...fallback, data: { ...fallback.data, comments: [report] } }, 'lock', 'token'), undefined);
});

test('one primary receives a fresh transient overlay; unrelated work and queue payload remain unchanged', async () => {
    const { handle, queued } = make('primary');
    const order: string[] = [];
    const result = await activateAutomaticCiBatch({
        ...defaults, handle,
        spool: makeSpool({
            seal: async () => { order.push('seal'); return { status: 'sealed' }; },
            readHandoff: async () => { order.push('read'); return { status: 'sealed', comments: [row] }; },
        }),
        verify: async (_scope, seen) => {
            assert.deepEqual(seen, row);
            order.push('verify');
            return { status: 'current', headSha: 'test-head', comment: report };
        },
    });
    assert.deepEqual(order, ['seal', 'read', 'verify']);
    assert.deepEqual(result, { status: 'ready', handle, overlay: [report], cohortIds: [row.id], headSha: 'test-head' });
    assert.deepEqual(queued.data.comments, []);
});

test('an unknown primary or unverified report is not consumed and the fallback does not run', async () => {
    const { handle } = make('fallback');
    const unknown = await activateAutomaticCiBatch({ ...defaults, handle,
        spool: makeSpool({ claim: async () => ({ status: 'primary-pending' }), seal: async () => assert.fail('must not seal') }) });
    assert.deepEqual(unknown, { status: 'wait', when: 61_000 });
    const cannotVerify = await activateAutomaticCiBatch({ ...defaults, handle, spool: makeSpool({
        settleHandoff: async () => assert.fail('must not settle unverified evidence'),
    }), verify: async () => ({ status: 'unverified' }) });
    assert.deepEqual(cannotVerify, { status: 'wait', when: 61_000 });
});

test('fallback exits empty before a run; cannot read overlay sealed by a live or canceled primary', async () => {
    const { handle } = make('fallback');
    for (const status of ['sealed', 'terminal'] as const) {
        const other = await activateAutomaticCiBatch({ ...defaults, handle,
            spool: makeSpool({ claim: async () => ({ status, executionJobId: anchor.primaryJobId }),
                readHandoff: async () => assert.fail('wrong owner must not read') }) });
        assert.deepEqual(other, { status: 'skip' });
    }
    let settled = 0;
    const stale = await activateAutomaticCiBatch({ ...defaults, handle, spool: makeSpool({
        settleHandoff: async () => { settled++; return { status: 'terminal' }; },
    }), verify: async () => ({ status: 'stale' }) });
    assert.equal(settled, 1);
    assert.deepEqual(stale, { status: 'skip' });
});

test('fallback requires exact durable Stop or exhausted failure; missing and resumable records remain unknown', async () => {
    const { handle } = make('fallback');
    const task = { taskId: anchor.primaryJobId, state: 'failed', correlationId: data.correlationId,
        issueRef: { repoOwner: data.repoOwner, repoName: data.repoName, number: data.pullRequestNumber } };
    const queued = make('primary').queued;
    const failure = { ...queued, getState: async () => 'failed' as const, attemptsMade: 2, opts: { attempts: 2 } };
    assert.equal(await inspectAutomaticCiPrimary(handle, async () => failure, async () => task), 'primary-unavailable');
    assert.equal(await inspectAutomaticCiPrimary(handle, async () => ({ ...failure, attemptsMade: 1 }), async () => task), undefined);
    assert.equal(await inspectAutomaticCiPrimary(handle, async () => undefined, async () => task), undefined);
    assert.equal(await inspectAutomaticCiPrimary(handle, async () => undefined, async () => ({
        ...task, state: 'cancelled', terminalReason: 'cancelled_by_user',
    })), 'primary-stopped');
    assert.equal(await inspectAutomaticCiPrimary(handle, async () => undefined, async () => ({
        ...task, state: 'cancelled', terminalReason: 'cancelled_label_removed',
    })), undefined);
});

test('an additional quota delay retains the same sealed executor and requires the actual BullMQ token', async () => {
    const { handle, queued } = make('primary');
    const due = Date.now() + 600_000;
    const calls: string[] = [];
    assert.equal(await retainAutomaticCiQuotaDelay(makeSpool({ deferExecution: async (_scope, lease, when) => {
        assert.equal(lease.jobId, queued.id);
        assert.equal(when, due);
        calls.push('persistent');
        return { status: 'deferred' };
    } }), handle, due), 'retained');
    await assert.rejects(delayAutomaticCiJob({ ...queued, token: 'queue-token', async moveToDelayed(when, token) {
        assert.equal(when, due);
        assert.equal(token, 'queue-token');
        calls.push('queue');
    } }, due), DelayedError);
    assert.deepEqual(calls, ['persistent', 'queue']);
    await assert.rejects(delayAutomaticCiJob({ ...queued, token: undefined, moveToDelayed: async () => assert.fail('not owned') }, due), /live queue token/);
});

test('only an explicit closed refusal ends the sealed cooldown; missing, lost, terminal or failed storage is not proof', async () => {
    const { handle } = make('primary');
    const due = Date.now() + 600_000;
    for (const [status, outcome] of [['deferred', 'retained'], ['duplicate', 'retained'], ['closed', 'closed']] as const) {
        assert.equal(await retainAutomaticCiQuotaDelay(makeSpool({ deferExecution: async () => ({ status }) }), handle, due), outcome);
    }
    for (const status of ['missing', 'wrong-owner', 'lease-lost', 'terminal', 'not-ready'] as const) {
        await assert.rejects(retainAutomaticCiQuotaDelay(makeSpool({ deferExecution: async () => ({ status }) }), handle, due), /could not retain/);
    }
    const failure = new Error('fixture: collector unavailable');
    await assert.rejects(retainAutomaticCiQuotaDelay(makeSpool({ deferExecution: async () => { throw failure; } }), handle, due), failure);
});

test('a durable closed collector permits only the elected owner to reconcile termination, with no report verification', async () => {
    for (const role of ['primary', 'fallback'] as const) {
        const { handle } = make(role);
        const spool = makeSpool({ claim: async () => ({ status: 'closed', executionJobId: handle.lease.jobId }),
            seal: async () => assert.fail('closed work must not seal again'), readHandoff: async () => assert.fail('closed work must not reconstruct its prompt') });
        assert.deepEqual(await activateAutomaticCiBatch({ ...defaults, handle, spool,
            verify: async () => assert.fail('closed work must not verify inputs') }), { status: 'expired' });
        const peer = make(role === 'primary' ? 'fallback' : 'primary').handle;
        assert.deepEqual(await activateAutomaticCiBatch({ ...defaults, handle: peer, spool }), { status: 'skip' });
        if (role === 'fallback') {
            assert.deepEqual(await activateAutomaticCiBatch({ ...defaults, handle, spool,
                readPrimary: async () => 'primary-stopped' }), { status: 'skip' });
            // A late inactive read after the exact CLOSED proof belongs to
            // fenced terminal reconciliation, not a generic skip receipt.
            let reads = 0;
            assert.deepEqual(await activateAutomaticCiBatch({ ...defaults, handle, spool,
                checkActive: async () => ++reads === 1 }), { status: 'expired' });
        }
    }
    const { handle } = make('primary');
    assert.deepEqual(await activateAutomaticCiBatch({ ...defaults, handle,
        spool: makeSpool({ claim: async () => ({ status: 'sealed', executionJobId: handle.lease.jobId }), readHandoff: async () => ({ status: 'closed', expiresAt: 10_000 }) }) }), { status: 'expired' });
});

test('live model or reasoning changes cannot run an accepted batch on a different route', () => {
    const pinned = { ...route, reasoningLevel: 'high' as const };
    assert.doesNotThrow(() => assertAutomaticCiRoute(pinned, pinned.llm, 'high'));
    assert.doesNotThrow(() => assertAutomaticCiRoute(undefined, 'ordinary-new-model', 'low'));
    assert.throws(() => assertAutomaticCiRoute(pinned, 'different-model', 'high'), AutomaticCiRouteChanged);
    assert.throws(() => assertAutomaticCiRoute(pinned, pinned.llm, 'low'), AutomaticCiRouteChanged);
});

test('a provider’s generic usage limit message is covered by the same durable deferral path', () => {
    assert.equal(isAutomaticCiDeferralError(new Error('usage limit reached')), true);
    assert.equal(isAutomaticCiDeferralError(new AutomaticCiRouteChanged()), true);
    assert.equal(isAutomaticCiDeferralError(new Error('provider connection interrupted')), false);
});

test('stale cohort IDs remain available to scrub history even when an eligible sibling runs', async () => {
    const { handle } = make('primary');
    const result = await activateAutomaticCiBatch({ ...defaults, handle,
        spool: makeSpool({ readHandoff: async () => ({ status: 'sealed', comments: [row, { ...row, id: 8 }] }) }),
        verify: async (_scope, seen) => seen.id === row.id ? { status: 'stale' }
            : { status: 'current', headSha: 'test-head', comment: { ...report, id: 8 } },
    });
    assert.equal(result.status, 'ready');
    if (result.status !== 'ready') throw new Error('Expected ready');
    assert.deepEqual(result.cohortIds, [2, 8]);
    assert.deepEqual(result.overlay.map(comment => comment.id), [8]);
});

test('missing or expired receipts never fall back to restarting original CI unpinned', async () => {
    const { handle } = make('primary');
    const verify = async () => assert.fail('no ledger, no executable reports');
    assert.deepEqual(await activateAutomaticCiBatch({
        ...defaults, handle, verify, spool: makeSpool({ claim: async () => ({ status: 'missing' }) }),
    }), { status: 'missing' });
    assert.deepEqual(await activateAutomaticCiBatch({
        ...defaults, handle, verify, spool: makeSpool({ readHandoff: async () => ({ status: 'missing' }) }),
    }), { status: 'missing' });
    assert.deepEqual(await activateAutomaticCiBatch({
        ...defaults, handle: make('fallback').handle, verify, spool: makeSpool({ claim: async () => ({ status: 'missing' }) }),
    }), { status: 'skip' });
});
