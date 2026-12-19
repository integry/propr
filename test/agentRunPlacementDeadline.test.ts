import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aliasCapacityWait, runWithAgentCapacityContext } from '../packages/core/src/agents/agentCapacity.js';
import { withAdmissionDeadline } from '../packages/core/src/agents/runtime/agentRunPlacementLaunch.js';
import { runWithExecutionAbortSignal } from '../packages/core/src/claude/docker/dockerExecutionOwnership.js';

test('placement pauses review admission on alias contention but bills recovery and global waits', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    t.mock.method(performance, 'now', () => Date.now());
    await runWithAgentCapacityContext({ reviewAnalysis: true }, () => withAdmissionDeadline({ timeout: 100 }, async bounds => {
        const wait = aliasCapacityWait('local', '1', bounds);
        t.mock.timers.tick(20);
        wait.observe(3);
        t.mock.timers.tick(500);
        assert.equal(bounds.signal.aborted, false);
        wait.recovering();
        t.mock.timers.tick(30);
        wait.observe(3);
        t.mock.timers.tick(500);
        wait.observe(2);
        t.mock.timers.tick(49);
        assert.equal(bounds.signal.aborted, false);
        t.mock.timers.tick(1);
        assert.equal(bounds.signal.reason, bounds.timeoutReason);
        assert.match(bounds.timeoutReason.message, /agent-run admission after 100ms/);
    }));
});

test('paused admission keeps both cancellation sources and stops its timer on return', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const source of ['owner', 'caller']) {
        const owner = new AbortController();
        const caller = new AbortController();
        const error = new Error(source);
        await runWithExecutionAbortSignal(owner.signal, () => withAdmissionDeadline({ timeout: 100, signal: caller.signal }, async bounds => {
            bounds.setAliasWaiting(true);
            (source === 'owner' ? owner : caller).abort(error);
            assert.equal(bounds.signal.reason, error);
            assert.throws(() => bounds.setAliasWaiting(false), reason => reason === error);
        }));
    }
    const signal = await withAdmissionDeadline({ timeout: 100 }, async bounds => bounds.signal);
    t.mock.timers.tick(500);
    assert.equal(signal.aborted, false);
});
