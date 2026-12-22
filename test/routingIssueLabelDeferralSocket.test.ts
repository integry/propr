import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { after, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import { RoutingWebSocketIntakeService, type RoutingWebSocketIntakeServiceOptions } from '../packages/core/src/intake/RoutingWebSocketIntakeService.ts';
import { GitHubRateLimitError } from '../packages/core/src/auth/githubRateLimit.ts';

after(closeConnection);
const flush = () => new Promise(resolve => setImmediate(resolve));
class Socket extends EventEmitter {
    static latest: Socket;
    readyState = 1;
    sent: Array<Record<string, unknown>> = [];
    constructor() { super(); Socket.latest = this; }
    send(frame: string) { this.sent.push(JSON.parse(frame)); }
    ping() {}
    close() { this.readyState = 3; }
    terminate() { this.close(); }
}

function event(sequence: number, attempt?: number) {
    return { type: 'event', sequence, ...(attempt === undefined ? {} : { issueLabelDeferral: { version: 1, attempt } }),
        delivery: { eventType: 'issues', deliveryId: 'original-123', installationId: 17, repositoryName: 'o/r',
            payload: { mode: 'inline', rawPayload: JSON.stringify({ action: 'labeled', note: 'historical' }) } } };
}

async function start(opts: Partial<RoutingWebSocketIntakeServiceOptions> = {}) {
    const svc = new RoutingWebSocketIntakeService({
        routingUrl: 'wss://routing.invalid', relayToken: 'synthetic-only', installationId: 17, webSocketFactory: Socket,
        issueLabelDeferralSupported: async () => true, issueLabelAuthMode: 'relay',
        dispatch: async () => assert.fail('historical payload must not be dispatched'),
        ...opts,
    });
    await svc.start();
    const socket = Socket.latest;
    socket.emit('open');
    await flush();
    return { svc, socket };
}

test('negotiated pre-admission cooldown sends a deferral, not an ACK; restarted recipient settles current intent', async () => {
    const at = Date.now() + 10_000;
    const initial = await start({ issueLabelOfferHandler: async o => {
        assert.equal(o.attempt, 0); assert.equal(o.installationId, '17');
        return { retryAtMs: at };
    } });
    try {
        assert.ok((initial.socket.sent[0].capabilities as string[]).includes('issue_label_deferral.v1'));
        initial.socket.emit('message', JSON.stringify(event(37, 0)));
        await flush();
        assert.deepEqual(initial.socket.sent.slice(1), [{ type: 'issue_label_deferral.v1', deliveryId: 'original-123', sequence: 37, retryAtMs: at }]);
        assert.equal(initial.svc.getStatus().lastAckAt, null);
    } finally { await initial.svc.stop(); }

    let checked = 0;
    const restarted = await start({ issueLabelOfferHandler: async o => {
        assert.equal(o.attempt, 1); checked++;
        return { disposition: { status: 'ignored', reason: 'intent_not_current' } };
    } });
    try {
        for (const seq of [52, 53]) {
            restarted.socket.emit('message', JSON.stringify(event(seq, 1)));
            await flush();
            assert.deepEqual(restarted.socket.sent.at(-1), { type: 'ack', deliveryId: 'original-123', sequence: seq, status: 'ignored', reason: 'intent_not_current' });
        }
        assert.equal(checked, 1);
    } finally { await restarted.svc.stop(); }
});
test('unoffered original or late ordinary dispatch error never emits a deferral', async () => {
    for (const attempt of [undefined, 0]) {
        let calls = 0, checks = 0;
        const { svc, socket } = await start({ dispatch: async () => { calls++; throw new GitHubRateLimitError(Date.now() + 10_000, undefined, '17'); },
            issueLabelOfferHandler: async () => { checks++; return { live: true }; } });
        try {
            socket.emit('message', JSON.stringify(event(37, attempt)));
            await flush();
            assert.equal(checks, attempt === 0 ? 1 : 0); assert.equal(calls, 1);
            assert.equal(socket.sent.length, 1);
        } finally { await svc.stop(); }
    }
});
test('legacy mode has no capability; malformed, disabled and non-inline offers never pull or dispatch', async () => {
    for (const [mode, attempt, payloadMode] of [[false, 1, 'inline'], [true, 4, 'inline'], [true, 1, 'pull']] as const) {
        const { svc, socket } = await start({ issueLabelDeferralSupported: async () => mode,
            issueLabelOfferHandler: async () => assert.fail('invalid offer'), fetchImpl: async () => assert.fail('no payload pull') });
        try {
            assert.equal((socket.sent[0].capabilities as string[]).includes('issue_label_deferral.v1'), mode);
            const frame = event(42, attempt);
            frame.delivery.payload.mode = payloadMode;
            socket.emit('message', JSON.stringify(frame));
            await flush();
            assert.deepEqual(socket.sent.at(-1), { type: 'ack', deliveryId: 'original-123', sequence: 42, status: 'ignored', reason: 'invalid_issue_label_offer' });
        } finally { await svc.stop(); }
    }
});

test('own-App API auth alongside a different Connect installation retains ordinary live dispatch', async () => {
    let dispatches = 0;
    const { svc, socket } = await start({
        issueLabelAuthMode: 'app', dispatch: async () => { dispatches++; return { status: 'accepted' }; },
        issueLabelOfferHandler: async () => assert.fail('API and relay installations cannot be assumed identical'),
    });
    try {
        assert.ok(!(socket.sent[0].capabilities as string[]).includes('issue_label_deferral.v1'));
        const original = event(71);
        original.delivery.installationId = 99;
        socket.emit('message', JSON.stringify(original));
        await flush();
        assert.equal(dispatches, 1);
        assert.deepEqual(socket.sent.at(-1), { type: 'ack', deliveryId: 'original-123', sequence: 71, status: 'accepted' });
    } finally { await svc.stop(); }
});
