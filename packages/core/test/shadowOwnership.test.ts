import assert from 'node:assert/strict';
import test from 'node:test';
import { compareShadowOwnership, type ShadowSnapshot } from '../src/intake/shadowOwnership.js';

const head = { lane: 'lane', occurrence: 'event', sequence: 1 };
const first = { agent: 'one', model: 'x' };
const second = { agent: 'two', model: 'y' };
const a = { instance: 'A', incarnation: '1', ready: true, authorized: true, capabilities: [first, second] };
const b = { ...a, instance: 'B' };
const owner = { instance: 'B', incarnation: '1' };
const snapshot: ShadowSnapshot = {
    head, state: 'idle', writesReconciled: true, pin: null, owner: null, required: [first, second], peers: [a, b],
};
const decide = (patch: Partial<ShadowSnapshot>) => compareShadowOwnership(head, { ...snapshot, ...patch });
const candidate = { outcome: 'candidate', ...owner };

test('one authorized, ready instance must support the entire matrix of agent/model pairs', () => {
    for (const change of [
        { authorized: false }, { ready: false }, { capabilities: [first] },
        { capabilities: [{ agent: 'two', model: 'x' }, { agent: 'one', model: 'y' }] },
    ]) {
        assert.deepEqual(decide({ peers: [{ ...a, ...change }, b] }), candidate);
    }
    const split = [{ ...a, capabilities: [first] }, { ...b, capabilities: [second] }];
    for (const peers of [[], split]) assert.deepEqual(decide({ peers }), { outcome: 'hold', reason: 'no-candidate' });
});

test('owner affinity survives missing readiness, model, restart or conflicting pin until a separate drain', () => {
    assert.deepEqual(decide({ owner }), candidate);
    assert.deepEqual(decide({ pin: 'B' }), candidate);
    assert.deepEqual(decide({ pin: 'C' }), { outcome: 'hold', reason: 'no-candidate' });
    for (const patch of [
        { pin: 'A' }, { peers: [a] }, { peers: [a, { ...b, incarnation: '2' }] },
        { peers: [a, { ...b, ready: false }] }, { peers: [a, { ...b, authorized: false }] },
        { peers: [a, { ...b, capabilities: [first] }] },
    ]) assert.deepEqual(decide({ ...patch, owner }), { outcome: 'hold', reason: 'handoff-required' });
});

test('no local fallback on outage, unresolved writes, expiry, or ambiguous ownership evidence', () => {
    assert.deepEqual(compareShadowOwnership(head, null), { outcome: 'hold', reason: 'unavailable' });
    assert.deepEqual(decide({ head: null }), { outcome: 'hold', reason: 'not-head' });
    for (const state of ['busy', 'expired', 'draining', 'unknown'] as const) {
        assert.deepEqual(decide({ state, owner }), { outcome: 'hold', reason: 'unsafe-lane' });
    }
    assert.deepEqual(decide({ writesReconciled: false, pin: 'A', owner }), { outcome: 'hold', reason: 'unsafe-lane' });
    for (const patch of [
        { peers: [a, b, { ...b, incarnation: '2', ready: false }] }, { peers: [a, { ...b, instance: '' }] },
        { owner: { ...owner, incarnation: '' } }, { pin: ' ' }, { required: [] }, { required: [{ ...first, model: '' }] },
    ]) assert.deepEqual(decide(patch), { outcome: 'hold', reason: 'ambiguous' });
});

test('matching malformed receipt keys are not evidence of a pending occurrence', () => {
    for (const change of [
        { lane: '' }, { occurrence: ' ' }, { sequence: 0 }, { sequence: -1 }, { sequence: 1.5 }, { sequence: 2 ** 53 },
    ]) {
        const receipt = { ...head, ...change };
        assert.deepEqual(compareShadowOwnership(receipt, { ...snapshot, head: receipt }), { outcome: 'hold', reason: 'ambiguous' });
    }
});

test('sparse or malformed evidence holds the entire comparison even after a valid candidate', () => {
    const malformed = [
        { required: new Array(1), peers: [{ ...a, capabilities: [] }] },
        { required: [first].concat(new Array(1), second) }, { required: [null] }, { required: null }, { required: 'one' },
        { peers: [a].concat(new Array(1), b) }, { peers: [a, null] }, { peers: null }, { peers: {} },
        { peers: [a, { ...b, ready: 1 }] }, { peers: [a, { ...b, authorized: 'true' }] },
        ...[null, {}, [first].concat(new Array(1), second), [null], [first, second, { agent: 'one' }]]
            .map(capabilities => ({ peers: [a, { ...b, capabilities }] })),
    ];
    for (const patch of malformed) {
        assert.deepEqual(decide(patch as Partial<ShadowSnapshot>), { outcome: 'hold', reason: 'ambiguous' });
    }
});
