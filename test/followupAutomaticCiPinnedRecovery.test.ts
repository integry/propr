import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { PinnedRecoveryHeld, publishRecoveredFollowup } from '../src/jobs/followupHandoffPinnedPush.js';
import type { FollowupHandoffRecord } from '../src/jobs/followupHandoffStore.js';
import type { ResumeFollowupHandoffParams, ResumeOutcome } from '../src/jobs/followupHandoffResumeTypes.js';

after(async () => { const { closeConnection } = await import('../packages/core/src/db/connection.js'); await closeConnection(); });

const expected = 'a'.repeat(40);
const result = 'b'.repeat(40);
const record = {
    repository: 'fixture/repo', target_repository: 'fixture/repo', pull_request: 19, branch_name: 'feature',
    head_ref: 'feature', base_ref: 'main', head_sha: expected, worktree_path: '/tmp/synthetic-pinned-followup',
    claimed_comments: JSON.stringify([{ automaticCiExact: true }]),
} as FollowupHandoffRecord;

const current = {
    state: 'open', number: 19,
    head: { ref: 'feature', sha: expected, repo: { full_name: 'fixture/repo' } },
    base: { ref: 'main' },
};
const make = (pull: typeof current, options: { remoteHead?: string; cancelled?: boolean } = {}) => {
    const calls: string[] = [];
    let cancelled = false;
    const params = {
        octokit: {
            request: async (method: string, args: Record<string, unknown>) => {
                assert.equal(method, 'GET /repos/{owner}/{repo}/pulls/{pull_number}');
                assert.deepEqual(args, { owner: 'fixture', repo: 'repo', pull_number: 19 });
                calls.push('read-pin');
                cancelled = options.cancelled ?? false;
                return { data: pull };
            },
        },
        git: {
            remoteBranchHead: async () => options.remoteHead ?? expected,
            push: async (_path: string, target: unknown, pin: { expectedHead: string; commitHash: string; beforePush(): Promise<void> }) => {
                assert.deepEqual(target, { repoOwner: 'fixture', repoName: 'repo', branchName: 'feature' });
                assert.equal(pin.expectedHead, expected);
                assert.equal(pin.commitHash, result);
                await pin.beforePush();
                calls.push('send');
                return { commitHash: result };
            },
        },
    } as unknown as ResumeFollowupHandoffParams;
    return {
        calls,
        replay: () => publishRecoveredFollowup({ params, record, commitHash: result }, {
            checkCancelled: async () => cancelled ? { outcome: 'awaiting_operator', reason: 'cancelled_by_user' } as ResumeOutcome : null,
            hold: async reason => { calls.push(reason); return { outcome: 'awaiting_operator', reason } as ResumeOutcome; },
        }),
    };
};

test('a pinned crash replay holds a closed, moved, retargeted or foreign pull before any push', async () => {
    for (const pull of [
        { ...current, state: 'closed' },
        { ...current, head: { ...current.head, sha: 'c'.repeat(40) } },
        { ...current, head: { ...current.head, repo: { full_name: 'unrelated/repo' } } },
        { ...current, base: { ref: 'other-base' } },
    ]) {
        const fixture = make(pull);
        await assert.rejects(fixture.replay, PinnedRecoveryHeld);
        assert.deepEqual(fixture.calls, ['read-pin', 'pr_binding_mismatch']);
    }
});

test('pinned recovery sends once for the exact open PR, unless cancellation wins during its last read', async () => {
    const fixture = make(current);
    assert.deepEqual(await fixture.replay(), { commitHash: result });
    assert.deepEqual(fixture.calls, ['read-pin', 'send']);

    const cancelled = make(current, { cancelled: true });
    await assert.rejects(cancelled.replay, PinnedRecoveryHeld);
    assert.deepEqual(cancelled.calls, ['read-pin']);
});

test('an already-landed exact recovery result needs no GitHub write', async () => {
    const fixture = make({ ...current, state: 'closed' }, { remoteHead: result });
    assert.deepEqual(await fixture.replay(), { commitHash: result });
    assert.deepEqual(fixture.calls, []);
});
