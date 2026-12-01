import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'idle-recovery-'));
const hintFile = path.join(directory, 'idle-wake-hint.json');
process.env.PROPR_IDLE_WAKE_HINT_FILE = hintFile;
process.env.DATA_DIR = directory;
process.env.PROPR_ADMIN_USERS = '';
process.env.PROPR_DEMO_MODE = 'false';
process.env.GH_AUTH_MODE = 'relay';
process.env.PROPR_GH_RELAY_URL = 'https://relay.example';
process.env.PROPR_GH_RELAY_TOKEN = 'test-relay-token';

const {
    RoutingWebSocketIntakeService,
    buildIdleWakeHint,
    closeConnection,
    connectReplaySince,
    db,
    getAuthenticatedOctokit,
    getEventPublisher,
    listNotifications,
    readIdleWakeHint,
    runMigrations,
    writeIdleWakeHint,
} = await import('@propr/core');
const { recoverFromIdleWake } = await import('../src/daemon/idleShutdown.js');
const { IDLE_LAST_WAKE_REDIS_KEY, IDLE_WAKE_SIGNAL_REDIS_KEY } = await import('@propr/shared');
after(async () => {
    await closeConnection();
    await rm(directory, { recursive: true, force: true });
});

class FakeRedis {
    values = new Map<string, string>();
    async get(key: string) { return this.values.get(key) ?? null; }
    async set(key: string, value: string) { this.values.set(key, value); return 'OK'; }
    async del(key: string) { this.values.delete(key); return 1; }
}

class FakeSocket {
    static last: FakeSocket | null = null;
    readyState = 1;
    sent: Array<Record<string, unknown>> = [];
    private listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    constructor() { FakeSocket.last = this; }
    on(event: string, listener: (...args: unknown[]) => void) { (this.listeners[event] ||= []).push(listener); }
    emit(event: string, ...args: unknown[]) { for (const listener of this.listeners[event] ?? []) listener(...args); }
    send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
    ping() {}
    close() { this.readyState = 3; }
    terminate() { this.readyState = 3; }
    frames(type: string) { return this.sent.filter(frame => frame.type === type); }
}

function routingService(dispatch: (payload: unknown) => Promise<void> = async () => undefined) {
    return new RoutingWebSocketIntakeService({
        routingUrl: 'wss://routing.example',
        relayToken: 'relay-secret',
        installationId: 42,
        reconnectDelayMs: 1,
        webSocketFactory: FakeSocket as never,
        dispatch,
    });
}

function sendWakeStatus(replayQueued = 0, overflow: Record<string, unknown> | null = null) {
    const socket = FakeSocket.last!;
    assert.equal(socket.frames('hello').length, 1);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'wake_status', replayQueued, overflow })));
}

const SHUTDOWN_AT = Date.UTC(2026, 10, 24, 2, 0, 0);

async function writeHint(nextDueAt: number | null, connect = false) {
    const hint = buildIdleWakeHint({
        shutdownAt: SHUTDOWN_AT,
        reason: 'idle for 900s',
        idleForMs: 900_000,
        nextDue: nextDueAt === null ? [] : [{ kind: 'automation', dueAt: nextDueAt, detail: 'scheduled automation' }],
        connect,
    });
    await writeIdleWakeHint(hint, hintFile);
    return hint;
}

test('a wake from an HTTP request records the wake, and the replay obligation is released only once Connect confirms automatic replay', async () => {
    await writeHint(SHUTDOWN_AT + 6 * 3_600_000, true);
    const redis = new FakeRedis();
    redis.values.set(IDLE_WAKE_SIGNAL_REDIS_KEY, 'http');
    const dispatched: unknown[] = [];
    const service = routingService(async payload => { dispatched.push(payload); });
    await service.start();
    const processStartedAt = Date.now() - 4_000;
    // Recovery starts before the socket opens; the replay waiter handles it.
    const recovery = recoverFromIdleWake({ redis: redis as never, routingService: service, processStartedAt, waitMs: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));
    FakeSocket.last!.emit('open');
    sendWakeStatus(1);
    const cachedIssue = { action: 'opened', issue: { number: 42, labels: [{ name: 'AI' }] } };
    FakeSocket.last!.emit('message', Buffer.from(JSON.stringify({
        type: 'event', sequence: 1,
        delivery: { deliveryId: 'cached-issue', eventType: 'issues', payload: { rawPayload: cachedIssue } },
    })));
    await recovery;
    assert.deepEqual(dispatched, [cachedIssue]);
    assert.equal(FakeSocket.last!.frames('ack')[0]?.deliveryId, 'cached-issue');

    const wake = JSON.parse(redis.values.get(IDLE_LAST_WAKE_REDIS_KEY)!);
    assert.equal(wake.source, 'http');
    assert.ok(wake.coldStartMs >= 4_000);
    assert.equal(wake.shutdownAt, new Date(SHUTDOWN_AT).toISOString());
    assert.equal(redis.values.has(IDLE_WAKE_SIGNAL_REDIS_KEY), false, 'the wake signal is consumed');

    const consumed = await readIdleWakeHint(hintFile);
    assert.equal(consumed?.wokeAt, wake.wokeAt);
    assert.equal(consumed?.connectReplay, 'accepted');

    // A plain restart afterwards is neither another wake nor another replay.
    redis.values.delete(IDLE_LAST_WAKE_REDIS_KEY);
    await recoverFromIdleWake({ redis: redis as never, routingService: service, processStartedAt, waitMs: 0 });
    assert.equal(redis.values.has(IDLE_LAST_WAKE_REDIS_KEY), false);
    assert.deepEqual(FakeSocket.last!.sent.map(frame => frame.type), ['hello', 'ack']);
    await service.stop();
});

test('a connection without a wake status leaves replay pending for the next start', async () => {
    await writeHint(null, true);
    const redis = new FakeRedis();
    const service = routingService();
    await service.start();
    FakeSocket.last!.emit('open');
    const recovery = recoverFromIdleWake({ redis: redis as never, routingService: service, processStartedAt: Date.now(), waitMs: 0 });
    await service.stop();
    await recovery;
    assert.deepEqual(FakeSocket.last!.sent.map(frame => frame.type), ['hello']);
    const afterFirst = await readIdleWakeHint(hintFile);
    assert.equal(typeof afterFirst?.wokeAt, 'string', 'the wake itself is recorded once');
    assert.equal(afterFirst?.connectReplay, 'pending');
    await service.stop();

    // Without Connect intake at all the obligation also stays.
    await recoverFromIdleWake({ redis: redis as never, routingService: null, processStartedAt: Date.now(), waitMs: 0 });
    assert.equal((await readIdleWakeHint(hintFile))?.connectReplay, 'pending');

    const next = routingService();
    await next.start();
    FakeSocket.last!.emit('open');
    sendWakeStatus();
    await recoverFromIdleWake({ redis: redis as never, routingService: next, processStartedAt: Date.now(), waitMs: 0 });
    assert.equal((await readIdleWakeHint(hintFile))?.connectReplay, 'accepted');
    await next.stop();
});

test('automatic replay confirmation survives reconnects and ignores stale or malformed wake status', async () => {
    const service = routingService();
    await service.start();
    try {
        const first = FakeSocket.last!;
        first.emit('open');
        const replay = service.waitForWakeStatus();
        let confirmed = false;
        void replay.then(value => { confirmed = value; });
        first.emit('close', 1006);
        for (let attempt = 0; attempt < 100 && FakeSocket.last === first; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        const second = FakeSocket.last!;
        assert.notEqual(first, second);
        second.emit('open');
        first.emit('message', Buffer.from(JSON.stringify({ type: 'wake_status', replayQueued: 0 })));
        second.emit('message', Buffer.from(JSON.stringify({ type: 'wake_status' })));
        await Promise.resolve();
        assert.equal(confirmed, false);

        sendWakeStatus();
        assert.equal(await replay, true);
        assert.equal(await service.waitForWakeStatus(), true, 'the second socket received the status before this waiter');
    } finally {
        await service.stop();
    }
});

test('a wake status with overflow warns an environment-only administrator in the Inbox', async t => {
    await runMigrations();
    assert.deepEqual(await db('instance_members').select('github_user_id'), []);
    const github = await getAuthenticatedOctokit();
    const request = t.mock.method(github, 'request', async (route: string, { username }: { username: string }) => {
        assert.equal(route, 'GET /users/{username}');
        return { data: username === 'env-admin' ? { id: 102, login: 'Env-Admin' } : null };
    });
    const publish = t.mock.method(getEventPublisher(), 'publishNotificationUpdate', async () => true);
    const service = routingService();
    process.env.PROPR_ADMIN_USERS = ' Env-Admin, env-admin, unknown-admin, ';
    try {
        await service.start();
        FakeSocket.last!.emit('open');
        sendWakeStatus(25, { dropped: 1, lastDroppedAt: new Date(SHUTDOWN_AT + 2_000).toISOString() });
        for (let attempt = 0; attempt < 100 && publish.mock.callCount() === 0; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        const { notifications } = await listNotifications('102');
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].title, 'Connect dropped deliveries while ProPR was offline');
        assert.match(notifications[0].body ?? '', /dropped 1 GitHub delivery/);
        assert.deepEqual(request.mock.calls.map(({ arguments: [, { username }] }) => username).sort(), ['env-admin', 'unknown-admin']);
    } finally {
        process.env.PROPR_ADMIN_USERS = '';
        await service.stop();
    }
});

test('a wake status with overflow warns administrators in the Inbox', async t => {
    await runMigrations();
    await db('instance_members').insert([
        { github_user_id: '100', github_username: 'admin', role: 'admin' },
        { github_user_id: '101', github_username: 'member', role: 'member' },
    ]);
    const publish = t.mock.method(getEventPublisher(), 'publishNotificationUpdate', async () => true);
    const service = routingService();
    await service.start();
    try {
        FakeSocket.last!.emit('open');
        const overflow = { dropped: 2, firstDroppedAt: new Date(SHUTDOWN_AT).toISOString(), lastDroppedAt: new Date(SHUTDOWN_AT + 1_000).toISOString(), limit: 25, relayTier: 'free' };
        sendWakeStatus(25, overflow);
        sendWakeStatus(25, overflow);
        for (let attempt = 0; attempt < 100 && publish.mock.callCount() === 0; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.equal(await service.waitForWakeStatus(), true);
        const { notifications } = await listNotifications('100');
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].title, 'Connect dropped deliveries while ProPR was offline');
        assert.match(notifications[0].body ?? '', /dropped 2 GitHub deliveries/);
        assert.equal(notifications[0].severity, 'warning');
        assert.equal((await listNotifications('101')).notifications.length, 0);
    } finally {
        await service.stop();
    }
});

test('a start at the hinted due time is a scheduled wake; the hint file stays readable', async () => {
    await writeHint(Date.now() - 1_000);
    const redis = new FakeRedis();
    await recoverFromIdleWake({ redis: redis as never, routingService: null, processStartedAt: Date.now(), waitMs: 0 });
    assert.equal(JSON.parse(redis.values.get(IDLE_LAST_WAKE_REDIS_KEY)!).source, 'schedule');
    const raw = JSON.parse(await readFile(hintFile, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(typeof raw.nextDueAt, 'string');
});

test('a Connect wake ping is named as the source', async () => {
    await writeHint(null);
    const redis = new FakeRedis();
    redis.values.set(IDLE_WAKE_SIGNAL_REDIS_KEY, 'connect_ping');
    await recoverFromIdleWake({ redis: redis as never, routingService: null, processStartedAt: Date.now(), waitMs: 0 });
    assert.equal(JSON.parse(redis.values.get(IDLE_LAST_WAKE_REDIS_KEY)!).source, 'connect_ping');
});

test('without a hint file the start is an ordinary start', async () => {
    await rm(hintFile, { force: true });
    const redis = new FakeRedis();
    await recoverFromIdleWake({ redis: redis as never, routingService: null, processStartedAt: Date.now(), waitMs: 0 });
    assert.equal(redis.values.size, 0);
});

test('replay confirmation for an earlier stop leaves a later stop pending', async () => {
    const earlier = new Date(SHUTDOWN_AT - 3_600_000).toISOString();
    await writeIdleWakeHint({ ...buildIdleWakeHint({ shutdownAt: SHUTDOWN_AT, reason: 'idle', idleForMs: 0, nextDue: [], connect: true, pendingReplaySince: earlier }) }, hintFile);
    assert.equal((await readIdleWakeHint(hintFile))?.replaySince, earlier);
    const redis = new FakeRedis();
    const service = routingService();
    await service.start();
    FakeSocket.last!.emit('open');
    const recovery = recoverFromIdleWake({ redis: redis as never, routingService: service, processStartedAt: Date.now(), waitMs: 0 });

    // Before the relay answers, another idle stop replaces the hint (carrying the same cursor).
    const laterStop = SHUTDOWN_AT + 3_600_000;
    for (let attempt = 0; attempt < 100 && !(await readIdleWakeHint(hintFile))?.wokeAt; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.ok((await readIdleWakeHint(hintFile))?.wokeAt);
    const laterIntakeStoppedAt = laterStop - 20_000;
    await writeIdleWakeHint(buildIdleWakeHint({ shutdownAt: laterStop, reason: 'idle', idleForMs: 0, nextDue: [], connect: true, pendingReplaySince: earlier, intakeStoppedAt: laterIntakeStoppedAt }), hintFile);
    sendWakeStatus();
    await recovery;
    const after = await readIdleWakeHint(hintFile);
    assert.equal(after?.shutdownAt, new Date(laterStop).toISOString(), 'the later stop is not overwritten');
    assert.equal(after?.wokeAt, undefined, 'the later stop is still a pending wake');
    assert.equal(after?.connectReplay, 'pending', 'deliveries cached since the later stop are still owed');
    assert.equal(after?.replaySince, undefined, 'the acknowledged replay covered the earlier interval');
    assert.equal(connectReplaySince(after!), new Date(laterIntakeStoppedAt).toISOString(), 'the later stop still owes everything since its intake disconnected');
    await service.stop();
});

test('only a pending direct webhook wake scans App deliveries and records the result once', async () => {
    const redis = new FakeRedis();
    const stops: string[] = [];
    const result = { scanned: 4, failed: 2, redelivered: 1, skipped: 1 };
    const recover = (intakeMode: string) => recoverFromIdleWake({
        redis: redis as never, routingService: null, processStartedAt: Date.now() - 20_000, waitMs: 0, intakeMode,
        recoverWebhooks: async stoppedAt => { stops.push(stoppedAt); return result; },
    });
    await rm(hintFile, { force: true });
    await recover('direct_webhook');
    for (const mode of ['polling', 'routing_websocket']) {
        await writeHint(null);
        await recover(mode);
    }
    const hint = await writeHint(null);
    const intakeStoppedAt = new Date(SHUTDOWN_AT - 1000).toISOString();
    await writeIdleWakeHint({ ...hint, intakeStoppedAt }, hintFile);
    await recover('direct_webhook');
    await recover('direct_webhook');
    assert.deepEqual(stops, [intakeStoppedAt]);
    assert.deepEqual(JSON.parse(redis.values.get(IDLE_LAST_WAKE_REDIS_KEY)!).webhookRecovery, result);
});
