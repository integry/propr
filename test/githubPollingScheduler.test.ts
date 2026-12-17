import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createGitHubPollingScheduler } from '../src/daemon/githubPollingScheduler.js';

function setup() {
    let now = 0;
    let id = 0;
    let polls = 0;
    let retryAt = 0;
    let activeSignal: AbortSignal | undefined;
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const errors: unknown[] = [];
    const timers = new Map<number, { deadline: number; callback: () => void }>();
    const polling = createGitHubPollingScheduler({
        poll: signal => {
            activeSignal = signal;
            polls++;
            return new Promise<void>((resolve, reject) => {
                finish = resolve;
                fail = reject;
            });
        },
        onError: error => { errors.push(error); },
        intervalMs: 100,
        now: () => now,
        rateLimitRetryAt: () => retryAt,
        scheduleTimeout: ((callback: () => void, delay: number) => {
            timers.set(++id, { deadline: now + delay, callback });
            return id;
        }) as unknown as typeof setTimeout,
        cancelTimeout: ((handle: number) => { timers.delete(handle); }) as unknown as typeof clearTimeout,
    });
    function tick(elapsed: number) {
        now += elapsed;
        for (const [handle, timer] of timers) {
            if (timer.deadline > now) continue;
            timers.delete(handle);
            timer.callback();
        }
    }
    return {
        polling, timers, errors, tick,
        count: () => polls,
        setRetryAt: (deadline: number) => { retryAt = deadline; },
        getSignal: () => activeSignal,
        finish: () => finish(),
        fail: (error: Error) => fail(error),
    };
}

test('slow poll cannot overlap; config reload bursts request one follow-up, and leave one timer', async () => {
    const { polling, tick, count, finish, timers } = setup();
    polling.requestPoll(); // Before startup, covered by the initial poll.
    polling.start();
    polling.start();
    await setImmediate();
    assert.equal(count(), 1);
    tick(500);
    polling.requestPoll();
    polling.requestPoll();
    polling.requestPoll();
    await setImmediate();
    assert.equal(count(), 1);
    assert.equal(timers.size, 0);

    finish();
    await setImmediate();
    assert.equal(count(), 2);
    finish();
    await setImmediate();
    assert.equal(timers.size, 1);
    tick(99);
    await setImmediate();
    assert.equal(count(), 2);
    tick(1);
    await setImmediate();
    assert.equal(count(), 3);
    finish();
    await polling.stop(250);
});

test('idle configuration refresh replaces the existing timer; failure still schedules one pass', async () => {
    const { polling, tick, count, finish, fail, errors, timers } = setup();
    polling.start();
    await setImmediate();
    finish();
    await setImmediate();
    assert.equal(timers.size, 1);
    tick(50);
    polling.requestPoll();
    await setImmediate();
    assert.equal(count(), 2);
    assert.equal(timers.size, 0);
    const error = new Error('temporary synthetic failure');
    fail(error);
    await setImmediate();
    assert.deepEqual(errors, [error]);
    assert.equal(timers.size, 1);
    tick(50); // Original timer has been canceled.
    await setImmediate();
    assert.equal(count(), 2);
    tick(50);
    await setImmediate();
    assert.equal(count(), 3);
    finish();
    await polling.stop(250);
});

test('configuration updates cannot bypass an API cooldown', async () => {
    const { polling, tick, count, finish, timers, setRetryAt } = setup();
    polling.start();
    await setImmediate();
    setRetryAt(400);
    polling.requestPoll();
    finish();
    await setImmediate();
    assert.equal(count(), 1);
    assert.equal(timers.size, 1);
    tick(200);
    polling.requestPoll();
    polling.requestPoll();
    tick(199);
    await setImmediate();
    assert.equal(count(), 1);
    assert.equal(timers.size, 1);
    tick(1);
    await setImmediate();
    assert.equal(count(), 2);
    finish();
    await polling.stop(250);
});

test('shutdown signals and waits for the active pass, suppresses the follow-up, and cannot rearm', async () => {
    const { polling, tick, count, finish, timers, getSignal } = setup();
    polling.start();
    await setImmediate();
    polling.requestPoll();
    let stopped = false;
    const stopping = polling.stop(250).then(() => { stopped = true; });
    await setImmediate();
    assert.equal(stopped, false);
    assert.equal(getSignal()?.aborted, true);
    finish();
    await stopping;
    assert.equal(timers.size, 0);
    polling.requestPoll();
    polling.start();
    tick(500);
    await setImmediate();
    assert.equal(count(), 1);
});

test('shutdown cancels the idle recurring timer', async () => {
    const { polling, tick, count, finish, timers } = setup();
    polling.start();
    await setImmediate();
    finish();
    await setImmediate();
    assert.equal(timers.size, 1);
    await polling.stop(250);
    assert.equal(timers.size, 0);
    tick(500);
    await setImmediate();
    assert.equal(count(), 1);
});

test('a permanently stalled request cannot hold shutdown or revive its timer on late completion', async () => {
    const { polling, tick, count, finish, timers, getSignal } = setup();
    polling.start();
    await setImmediate();
    polling.requestPoll();
    const stopping = polling.stop(250);
    assert.equal(getSignal()?.aborted, true);
    assert.equal(timers.size, 1); // Only the shutdown deadline.
    tick(250);
    assert.equal(await stopping, false);
    assert.equal(timers.size, 0);
    finish(); // Transport completes after shutdown has moved on.
    await setImmediate();
    polling.requestPoll();
    tick(500);
    assert.equal(count(), 1);
    assert.equal(timers.size, 0);
});
