import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import type { CommentJobData } from '@propr/core';
import { fixtureClaudeOAuthLogin } from './fixtures/claudeOAuthLogin.js';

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
const { ORPHANED_MACHINE_IDLE_MS, setFlyCredentialRecoveryReporter } = await import('../packages/core/src/agents/runtime/fly/orphans.ts');
type CredentialRecoveryFailure = import('../packages/core/src/agents/runtime/fly/orphans.ts').FlyCredentialRecoveryFailure;
const { machineLimitRetry } = await import('../packages/core/src/agents/runtime/fly/machineLimit.ts');
const { RUN } = await import('../packages/core/src/agents/runtime/fly/wrapper.ts');
const { closeConnection } = await import('../packages/core/src/db/connection.ts');
const { LocalMachines, localFlyEnv } = await import('./fixtures/flyLocalMachines.ts');
const { flyCrashRunSpec } = await import('./fixtures/flyCrashRunSpec.ts');
const { killWorkerMidRun, machinesRoot, waitFor } = await import('./fixtures/flyCrashHarness.ts');

after(closeConnection);

const silent = { info() {}, warn() {} } as never;

test('a worker killed mid-run on Fly Machines: recovery ends the orphaned Machine and the task runs again', { timeout: 180_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const taskId = 'pr-comment-task';
    const { id, output } = await killWorkerMidRun(t, root, api, taskId);
    // No worker probes the Machine any more.
    const seen = fs.statSync(path.join(api.runDir(id), 'seen')).mtimeMs;
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(fs.statSync(path.join(api.runDir(id), 'seen')).mtimeMs, seen);
    assert.doesNotMatch(output(), /^exit /m, 'the worker never settled the run');
    assert.equal(api.status(id), 'running', 'the guest keeps running without its worker');

    // The agent finishes after its worker is gone. Its Machine stays started, waiting for collection.
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the agent exits');
    assert.deepEqual((await api.listTaskMachines(taskId)).map(({ id, state }) => ({ id, state })), [{ id, state: 'started' }]);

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
    assert.deepEqual((await api.listTaskMachines(taskId)).map(({ id, state }) => ({ id, state })), [{ id, state: 'destroyed' }]);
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

test('a worker killed during a read-only run: after the restart its orphaned Machine is destroyed within about a minute and the retry gets its slot', { timeout: 180_000 }, async t => {
    const { root, api } = machinesRoot(t);
    // Fly has room for one Machine: the retry cannot start while the orphan holds it.
    api.machineLimit = 1;
    const retryTimings = { ...machineLimitRetry };
    Object.assign(machineLimitRetry, { firstDelayMs: 500, maxDelayMs: 1000, totalMs: 150_000 });
    t.after(() => { Object.assign(machineLimitRetry, retryTimings); });
    const taskId = 'review-task';
    const { id } = await killWorkerMidRun(t, root, api, taskId);

    // The review finishes after its worker is gone. It leaves no workspace result and has no credentials to return.
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the agent exits');
    assert.equal(fs.existsSync(path.join(api.runDir(id), 'workspace', 'result.bundle')), false);

    // The control plane restarts at once. Its startup sweep finds the Machine in recent contact and checks it again later.
    const restartedAt = Date.now();
    const runtime = new FlyMachinesRuntime(api, { ...localFlyEnv(), PROPR_FLY_MACHINES_MAX: '1' }, async () => []);
    t.after(() => runtime.close());
    await runtime.initialize();
    assert.equal(api.gone_(id), false, 'a Machine a worker contacted moments ago is not ended');

    // BullMQ retries the stalled job without inspecting the old task: the retry waits for Fly capacity.
    const retry = runtime.start(flyCrashRunSpec(), { taskId: 'review-task-retry', timeout: 600_000 });
    await waitFor(() => api.gone_(id), 'the orphaned Machine is destroyed', 90_000);
    const goneAfterMs = Date.now() - restartedAt;
    assert.ok(goneAfterMs <= ORPHANED_MACHINE_IDLE_MS + 15_000, `destroyed ${goneAfterMs} ms after the restart`);
    assert.ok(fs.existsSync(path.join(api.dir(id), 'destroyed')), 'the worker destroyed it; the guest did not wait out its retrieval window');

    // The retry gets the freed capacity, runs to completion and removes its own Machine.
    assert.equal((await retry.wait()).exitCode, 0);
    await retry.release!();
    const machines = api.machines();
    assert.equal(machines.length, 2);
    assert.ok(machines.every(machine => api.gone_(machine.id)), 'no agent Machine is left');
});

test('an exited guest with nothing to keep ends itself once its lost worker stays out of contact for the orphan window', { timeout: 120_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const guestOrphanTimeoutMs = 3000;
    const { id } = await killWorkerMidRun(t, root, api, 'review-task', guestOrphanTimeoutMs);
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the agent exits');
    const exitedAt = Date.now();

    // Nobody sweeps or collects: the guest returns instead of waiting 900 s for retrieval, and auto_destroy removes it.
    await waitFor(() => api.gone_(id), 'the guest ends itself', 30_000);
    assert.ok(Date.now() - exitedAt >= guestOrphanTimeoutMs - 1000, 'the guest waited for the orphan window');
    assert.equal(fs.existsSync(path.join(api.dir(id), 'destroyed')), false, 'nothing destroyed it');
});

/**
 * A Claude login whose canonical store is `root/canonical`, with per-run copies and recovery records under
 * `root/runs`. The env reaches the worker process the test spawns. Failed and completed recoveries are captured.
 */
function claudeLogin(t: { after(fn: () => void): void }, root: string) {
    const canonical = path.join(root, 'canonical');
    fs.mkdirSync(canonical);
    const file = path.join(canonical, '.credentials.json');
    fs.writeFileSync(file, fixtureClaudeOAuthLogin('original'));
    const saved = { runs: process.env.PROPR_AGENT_CREDENTIAL_RUN_DIR, login: process.env.FLY_CRASH_CREDENTIAL_ROOT };
    process.env.PROPR_AGENT_CREDENTIAL_RUN_DIR = path.join(root, 'runs');
    process.env.FLY_CRASH_CREDENTIAL_ROOT = canonical;
    const failures: CredentialRecoveryFailure[] = [];
    const recovered: string[] = [];
    setFlyCredentialRecoveryReporter({ failed: async failure => { failures.push(failure); }, recovered: async (_app, machine) => { recovered.push(machine); } });
    t.after(() => {
        setFlyCredentialRecoveryReporter(undefined);
        for (const [name, value] of [['PROPR_AGENT_CREDENTIAL_RUN_DIR', saved.runs], ['FLY_CRASH_CREDENTIAL_ROOT', saved.login]] as const) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
    });
    return { file, failures, recovered, records: () => fs.readdirSync(path.join(root, 'runs', 'fly-recovery')).filter(name => name.endsWith('.json')) };
}

const refreshed = fixtureClaudeOAuthLogin('rotated');
const guestCredentials = (api: InstanceType<typeof LocalMachines>, id: string) => path.join(api.dir(id), 'fs', 'home', 'node', '.claude', '.credentials.json');

test('a worker killed after the agent refreshed its login: recovery writes the new token back before the retry, which runs with it', { timeout: 180_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const login = claudeLogin(t, root);
    const taskId = 'review-task';
    const { id } = await killWorkerMidRun(t, root, api, taskId);
    assert.deepEqual(login.records().length, 1, 'the worker kept a recovery record before creating the Machine');

    // The CLI refreshes (rotating the tokens: the stored refresh token is now dead) and exits; nobody writes it back.
    fs.writeFileSync(path.join(root, 'refresh-credentials'), refreshed);
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the agent exits');
    assert.equal(fs.readFileSync(guestCredentials(api, id), 'utf8'), refreshed);
    assert.ok(fs.existsSync(path.join(api.runDir(id), 'credential-pending')));
    assert.notEqual(fs.readFileSync(login.file, 'utf8'), refreshed);

    // The restarted worker's recovery inspects the task before retrying it: the token is back before it reports the Machine stopped.
    const runtime = new FlyMachinesRuntime(api, localFlyEnv(), async () => []);
    api.age(id, ORPHANED_MACHINE_IDLE_MS + 1000);
    assert.equal(await runtime.inspectTaskLiveness(taskId), 'stopped');
    assert.equal(fs.readFileSync(login.file, 'utf8'), refreshed, 'the refreshed token was written back');
    assert.ok(api.gone_(id) && fs.existsSync(path.join(api.dir(id), 'destroyed')), 'the Machine is destroyed once its credentials are back');
    assert.deepEqual(login.failures, []);
    assert.deepEqual(login.recovered, [id]);
    assert.deepEqual(login.records(), [], 'the recovery record is gone');

    // The retry stages the recovered token, not the dead one.
    fs.rmSync(path.join(root, 'refresh-credentials'));
    const retry = runtime.start(flyCrashRunSpec(), { taskId: 'review-task-retry', timeout: 600_000 });
    await waitFor(() => api.machines().length === 2, 'the retry creates its Machine');
    const retryId = api.machines().find(machine => machine.id !== id)!.id;
    assert.equal(fs.readFileSync(guestCredentials(api, retryId), 'utf8'), refreshed);
    assert.equal((await retry.wait()).exitCode, 0);
    await retry.release!();
    assert.ok(api.gone_(retryId));
    assert.equal(fs.readFileSync(login.file, 'utf8'), refreshed);
});

test('a launch that staged its credentials before a sweep recovered refreshed ones stages them again', { timeout: 180_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const login = claudeLogin(t, root);
    const { id } = await killWorkerMidRun(t, root, api, 'review-task');
    fs.writeFileSync(path.join(root, 'refresh-credentials'), refreshed);
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the agent exits');
    api.age(id, ORPHANED_MACHINE_IDLE_MS + 1000);
    fs.rmSync(path.join(root, 'refresh-credentials'));

    // BullMQ retries without inspecting the old task: the launch's own sweep recovers the token before the Machine is created.
    const runtime = new FlyMachinesRuntime(api, localFlyEnv(), async () => []);
    const retry = runtime.start(flyCrashRunSpec(), { taskId: 'review-task-retry', timeout: 600_000 });
    await waitFor(() => api.machines().length === 2, 'the retry creates its Machine');
    const retryId = api.machines().find(machine => machine.id !== id)!.id;
    assert.equal(fs.readFileSync(login.file, 'utf8'), refreshed);
    assert.equal(fs.readFileSync(guestCredentials(api, retryId), 'utf8'), refreshed, 'the retry runs with the recovered token');
    assert.ok(api.gone_(id));
    assert.equal((await retry.wait()).exitCode, 0);
    await retry.release!();
});

test('refreshed credentials that cannot be collected keep the Machine and are reported for the task and the provider', { timeout: 180_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const login = claudeLogin(t, root);
    const taskId = 'review-task';
    const { id } = await killWorkerMidRun(t, root, api, taskId);
    fs.writeFileSync(path.join(root, 'refresh-credentials'), refreshed);
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the agent exits');
    const original = fs.readFileSync(login.file, 'utf8');

    api.failExports = true;
    const runtime = new FlyMachinesRuntime(api, localFlyEnv(), async () => []);
    api.age(id, ORPHANED_MACHINE_IDLE_MS + 1000);
    // The failure is definitive for this check: the task may retry, and the operator is told.
    assert.equal(await runtime.inspectTaskLiveness(taskId), 'stopped');
    assert.equal(api.gone_(id), false, 'the Machine holding the only valid token is kept');
    assert.equal(fs.readFileSync(login.file, 'utf8'), original);
    assert.equal(login.failures.length, 1);
    const [failure] = login.failures;
    assert.equal(failure.provider, 'claude');
    assert.equal(failure.taskId, taskId);
    assert.equal(failure.machine, id);
    assert.match(failure.location, new RegExp(`Fly app agents, Machine ${id}, /home/node/.claude`));
    assert.equal(failure.reason, 'export failed for /home/node/.claude/.credentials.json: exec exit code 1 (no stderr)');
    assert.equal(login.records().length, 1, 'the recovery record stays for another attempt');

    // Reported once; a later check that can collect writes the token back, clears the report and destroys the Machine.
    assert.equal(await runtime.inspectTaskLiveness(taskId), 'stopped');
    assert.equal(login.failures.length, 1);
    api.failExports = false;
    assert.equal(await runtime.inspectTaskLiveness(taskId), 'stopped');
    assert.equal(fs.readFileSync(login.file, 'utf8'), refreshed);
    assert.deepEqual(login.recovered, [id]);
    assert.ok(api.gone_(id));
});
