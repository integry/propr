import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CommentJobData } from '@propr/core';

// Fly Machines runs whose worker process dies, against real guest wrappers (see fixtures/flyLocalMachines.ts).

const queueAdd = mock.fn(async (_name: string, _data: CommentJobData, _options: { delay: number }) => ({ id: `replacement-${queueAdd.mock.callCount()}` }));
await mock.module('@propr/core', {
    namedExports: {
        inspectTaskContainerLivenessForTask: async () => { throw new Error('not the Docker runtime'); },
        inspectLegacyDockerContainerLivenessForTask: async () => { throw new Error('not the Docker runtime'); },
        issueQueue: { add: queueAdd },
        TaskStates: { PENDING: 'pending', PROCESSING: 'processing', CANCELLED: 'cancelled' },
        getPendingPrCommentsKey: (owner: string, repo: string, pr: number) => `pending-pr-comments:${owner}:${repo}:${pr}`,
    },
});
const { evaluatePRCommentPreExecutionRecovery } = await import('../src/jobs/prCommentCollisionRecovery.js');
const { FlyMachinesRuntime } = await import('../packages/core/src/agents/runtime/flyMachinesRuntime.ts');
const { ORPHANED_MACHINE_IDLE_MS } = await import('../packages/core/src/agents/runtime/fly/orphans.ts');
const { RUN } = await import('../packages/core/src/agents/runtime/fly/wrapper.ts');
const { closeConnection } = await import('../packages/core/src/db/connection.ts');
const { LocalMachines, localFlyEnv } = await import('./fixtures/flyLocalMachines.ts');
const { flyCrashRunSpec } = await import('./fixtures/flyCrashRunSpec.ts');

after(closeConnection);

const workerFixture = fileURLToPath(new URL('./fixtures/flyCrashWorker.ts', import.meta.url));
const silent = { info() {}, warn() {} } as never;

async function waitFor(condition: () => boolean, what: string, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting until ' + what);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

function machinesRoot(t: { after(fn: () => void): void }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-crash-'));
    const api = new LocalMachines(root);
    t.after(() => { api.cleanup(); fs.rmSync(root, { recursive: true, force: true }); });
    return { root, api };
}

test('a worker killed mid-run on Fly Machines: recovery ends the orphaned Machine and the task runs again', { timeout: 180_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const taskId = 'pr-comment-task';
    // One process (no tsx CLI wrapper), so SIGKILL ends the worker itself.
    const worker = spawn(process.execPath, ['--import', 'tsx', workerFixture, root, taskId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    worker.stdout.on('data', chunk => { output += chunk; });
    worker.stderr.on('data', chunk => { output += chunk; });
    const exited = once(worker, 'exit');
    t.after(() => { worker.kill('SIGKILL'); });

    // The worker creates the Machine, opens the start gate and keeps probing the running agent.
    let id = '';
    await waitFor(() => {
        id = api.machines()[0]?.id ?? '';
        return !!id && api.status(id) === 'running' && fs.existsSync(path.join(api.runDir(id), 'seen'));
    }, 'the worker drives a running agent: ' + output);
    worker.kill('SIGKILL');
    await exited;
    // No worker probes the Machine any more.
    const seen = fs.statSync(path.join(api.runDir(id), 'seen')).mtimeMs;
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(fs.statSync(path.join(api.runDir(id), 'seen')).mtimeMs, seen);
    assert.doesNotMatch(output, /^exit /m, 'the worker never settled the run');
    assert.equal(api.status(id), 'running', 'the guest keeps running without its worker');

    // The agent finishes after its worker is gone. Its Machine stays started, waiting for collection.
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the agent exits');
    assert.deepEqual(await api.listTaskMachines(taskId), [{ id, state: 'started' }]);

    // The restarted worker: BullMQ retries the stalled job, and PR comment recovery inspects the task.
    const runtime = new FlyMachinesRuntime(api, localFlyEnv(), async () => []);
    const recover = (task: string, data: Partial<CommentJobData>) => evaluatePRCommentPreExecutionRecovery({
        job: { name: 'processPullRequestComment', data } as never, taskId: task, pickedUpComments: [], correlatedLogger: silent,
        stateManager: { getTaskState: async () => null } as never, redisClient: {} as never, getRuntime: async () => runtime as never,
    });
    // Right after the restart the Machine was in contact moments ago: a worker may still drive it.
    const first = await recover(taskId, {});
    assert.equal(first.result?.reason, 'agent_container_already_running');
    assert.equal(api.gone_(id), false);
    const replacementId = (await queueAdd.mock.calls.at(-1)!.result!).id;
    const replacement = queueAdd.mock.calls.at(-1)!.arguments[1];

    // Two minutes pass with no worker contact: the replacement's recovery ends the orphan instead of rescheduling again.
    api.age(id, ORPHANED_MACHINE_IDLE_MS + 1000);
    const second = await recover(replacementId, replacement);
    assert.equal(second.result, undefined, 'the recovered job goes on to run the agent');
    assert.deepEqual(await api.listTaskMachines(taskId), [{ id, state: 'destroyed' }]);
    assert.equal(await runtime.inspectTaskLiveness(taskId), 'not_found');

    // The retry runs to completion and removes its own Machine.
    const retry = runtime.start(flyCrashRunSpec(), { taskId: replacementId, timeout: 600_000 });
    assert.equal((await retry.wait()).exitCode, 0);
    await retry.release!();
    const machines = api.machines();
    assert.equal(machines.length, 2);
    assert.ok(machines.every(machine => api.gone_(machine.id)), 'no agent Machine is left');
    assert.equal(await runtime.inspectTaskLiveness(replacementId), 'not_found');
});

test('recovery keeps a Machine whose workspace result its worker failed to collect until the guest retention ends', { timeout: 120_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const taskId = 'pr-comment-task';
    fs.writeFileSync(path.join(root, 'finish'), '');
    fs.writeFileSync(path.join(root, 'leave-workspace-result'), '');
    api.failReads.add(RUN + '/workspace/result.bundle');
    const runtime = new FlyMachinesRuntime(api, localFlyEnv(10), async () => []);

    // The clone run finishes but its workspace bundle cannot be collected: the Machine is kept for recovery.
    const run = runtime.start(flyCrashRunSpec(), { taskId, timeout: 600_000 });
    const result = await run.wait();
    assert.match(result.outputIncomplete ?? '', /Fly workspace result retrieval failed/);
    const [{ id }] = api.machines();
    assert.match(run.recoveryLocation ?? '', new RegExp(`Machine ${id}, ${RUN}/workspace`));
    await run.release!();
    assert.equal(api.gone_(id), false);

    // The run settled, so this process no longer owns the Machine, and no worker contacts it again.
    api.age(id, ORPHANED_MACHINE_IDLE_MS + 1000);
    assert.equal(await runtime.inspectTaskLiveness(taskId), 'stopped', 'the task may run again');
    assert.equal(api.gone_(id), false, 'the retained result is not destroyed');
    assert.ok(fs.existsSync(path.join(api.runDir(id), 'workspace', 'result.bundle')));

    // The guest ends itself when its retention window passes, and Fly removes the Machine.
    await waitFor(() => api.gone_(id), 'the guest retention window ends');
    assert.equal(fs.existsSync(path.join(api.dir(id), 'destroyed')), false, 'nothing destroyed it early');
    assert.equal(await runtime.inspectTaskLiveness(taskId), 'not_found');
});
