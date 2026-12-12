import assert from 'node:assert/strict';
import test from 'node:test';
import { issueExecutionKnownStopped, observeIssueAgentInvocation, withIssueExecutionEvidence, witnessIssueRuntime } from '../src/agents/runtime/issueExecutionEvidence.js';

function evidence() {
    return { taskId: 'owner/repo#17:run1', invoked: false, activeRuntimeCalls: 0, observedRuntimeCalls: 0 };
}

test('an exited and inspected runtime gives evidence independent of a provider error result', async () => {
    const run = evidence();
    assert.equal(issueExecutionKnownStopped(run), true);
    await withIssueExecutionEvidence(run, async () => {
        observeIssueAgentInvocation(run.taskId, '/worktree');
        assert.equal(issueExecutionKnownStopped(run), false);
        const result = await witnessIssueRuntime(run.taskId, '/worktree', async (observe, starting) => {
            starting();
            const returned = { exitCode: 1 };
            await observe(returned, async () => true);
            return returned;
        });
        assert.equal(result.exitCode, 1);
    });
    assert.equal(issueExecutionKnownStopped(run), true);
});

test('transport rejection, incomplete output and foreign runs never certify an issue execution', async () => {
    for (const failed of ['disconnect', 'workspace-return', 'unavailable-inspection', 'other-run', 'other-worktree']) {
        const run = evidence();
        await withIssueExecutionEvidence(run, async () => {
            observeIssueAgentInvocation(run.taskId, '/worktree');
            const started = witnessIssueRuntime(failed === 'other-run' ? 'other' : run.taskId, failed === 'other-worktree' ? '/other' : '/worktree', async (observe, starting) => {
            starting();
                if (failed === 'disconnect') throw new Error('lost connection');
                const result = { exitCode: 0 };
                await observe(result, async () => failed !== 'unavailable-inspection');
                if (failed === 'workspace-return') throw new Error('return failed');
                return result;
            });
            await started.catch(() => {});
        });
        assert.equal(issueExecutionKnownStopped(run), false, failed);
    }

    const incomplete = evidence();
    await withIssueExecutionEvidence(incomplete, async () => {
        observeIssueAgentInvocation(incomplete.taskId, '/worktree');
        await witnessIssueRuntime(incomplete.taskId, '/worktree', async (observe, starting) => {
            starting();
            const result = { exitCode: 1, outputIncomplete: 'Disconnected' };
            await observe(result, async () => assert.fail('an incomplete outcome cannot certify exit'));
            return result;
        });
    });
    assert.equal(issueExecutionKnownStopped(incomplete), false);
});


test('a capabilities check refusing the run before runtime start leaves no live ownership', async () => {
    const run = evidence();
    await withIssueExecutionEvidence(run, async () => {
        observeIssueAgentInvocation(run.taskId, '/worktree');
        await assert.rejects(witnessIssueRuntime(run.taskId, '/worktree', async () => {
            throw new Error('Configured runtime does not support requested capabilities');
        }), /does not support/);
    });
    assert.equal(issueExecutionKnownStopped(run), true);
});
