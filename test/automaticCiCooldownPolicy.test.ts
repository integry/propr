import test from 'node:test';
import assert from 'node:assert/strict';
import {
    compatibleAutomaticCiRoute, boundedAutomaticCiWake,
    AUTOMATIC_CI_WAKE_SLACK_MS, MAX_AUTOMATIC_CI_COOLDOWN_MS,
} from '../packages/core/src/webhook/automaticCiCooldownPolicy.js';

test('a collector must have the same repository, PR, branch, model and reasoning', () => {
    const pinned = { repoOwner: 'Acme', repoName: 'Demo', pullRequestNumber: 3, branchName: 'fix/ci', llm: 'opus55', reasoningLevel: 'high' };
    assert(compatibleAutomaticCiRoute(pinned, { ...pinned, repoOwner: 'acme', repoName: 'demo' }));
    for (const delta of [{ repoOwner: 'other' }, { repoName: 'other' }, { pullRequestNumber: 4 },
        { branchName: undefined }, { branchName: 'fix/CI' }, { llm: null }, { llm: 'codex' }, { reasoningLevel: 'low' }]) {
        assert(!compatibleAutomaticCiRoute(pinned, { ...pinned, ...delta }));
    }
});

test('only a future authoritative BullMQ score inside the bounded horizon can be used', () => {
    const now = 1_800_000_000_000;
    const wake = now + 3 * 60 * 60 * 1000;
    const score = (time: number, sequence = 0) => String(time * 0x1000 + sequence);
    assert.deepEqual(boundedAutomaticCiWake(score(wake, 4095), now), { wake, retainedUntil: wake + AUTOMATIC_CI_WAKE_SLACK_MS });
    for (const invalid of [null, '', 'NaN', '1e10', '-', '-1', 'Infinity', '1.0', '9007199254740992', score(now), score(now - 1),
        score(now + MAX_AUTOMATIC_CI_COOLDOWN_MS + 1)]) {
        assert.equal(boundedAutomaticCiWake(invalid, now), undefined);
    }
});
