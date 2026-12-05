import assert from 'node:assert/strict';
import { after, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';

after(async () => {
    const { db } = await import('../src/db/connection.js');
    await db.destroy();
});

test('loadAutoResolveMergeConflictsMaxAttempts reads valid values and falls back to default 3', async () => {
    const {
        DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS,
        loadAutoResolveMergeConflictsMaxAttempts,
    } = await import('../src/config/mergeConflictSettings.js');

    assert.equal(
        await loadAutoResolveMergeConflictsMaxAttempts({ readConfig: async () => 6 as never }),
        6,
    );
    assert.equal(
        await loadAutoResolveMergeConflictsMaxAttempts({ readConfig: async () => '12' as never }),
        12,
    );
    assert.equal(
        await loadAutoResolveMergeConflictsMaxAttempts({ readConfig: async () => 0 as never }),
        DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS,
    );
    assert.equal(
        await loadAutoResolveMergeConflictsMaxAttempts({ readConfig: async () => 51 as never }),
        DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS,
    );
    assert.equal(
        await loadAutoResolveMergeConflictsMaxAttempts({
            readConfig: async () => {
                throw new Error('db unavailable');
            },
        }),
        DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS,
    );
});

test('maybeQueueConflictResolution forwards maxAttemptsPerWindow to Redis reservation and skips once exceeded', async () => {
    const { maybeQueueConflictResolution } = await import('../src/webhook/mergeConflictAutoResolve.js');

    const observedLimits: number[] = [];
    const redisClient = {
        get: async () => null,
        set: async () => 'OK',
        del: async () => 1,
        incr: async () => 1,
        decr: async () => 0,
        expire: async () => 1,
        eval: async (_script: string, _numKeys: number, ...args: Array<string | number>) => {
            // args = [dedupKey, attemptsKey, now, dedupTtl, maxAttempts, attemptWindow]
            const maxAttempts = Number(args[4]);
            observedLimits.push(maxAttempts);
            return observedLimits.length > maxAttempts ? 'attempt_limit' : 'already_queued';
        },
    };

    const baseOptions = {
        owner: 'acme',
        repoName: 'app',
        prNumber: 42,
        trigger: 'push' as const,
        redisClient,
        correlationId: 'test-corr',
        setting: { enabled: true, source: 'instance' as const, repositoryOverride: null, instanceDefault: true },
        maxAttemptsPerWindow: 6,
        pullRequest: {
            number: 42,
            state: 'open',
            draft: false,
            mergeable: false,
            mergeable_state: 'dirty',
            labels: [{ name: 'propr' }],
            head: { ref: 'feat/x', sha: 'head1', repo: {} },
            base: { ref: 'main', sha: 'base1' },
        },
        octokit: {} as never,
        deps: { pollDelaysMs: [], hasTaskForPullRequest: async () => true },
    };

    for (let i = 0; i < 6; i++) {
        const res = await maybeQueueConflictResolution(baseOptions);
        assert.equal(res.outcome, 'skipped');
        assert.equal(res.reason, 'already_queued');
    }

    const seventh = await maybeQueueConflictResolution(baseOptions);
    assert.equal(seventh.outcome, 'skipped');
    assert.equal(seventh.reason, 'attempt_limit');
    assert.deepEqual(observedLimits, [6, 6, 6, 6, 6, 6, 6]);
});
