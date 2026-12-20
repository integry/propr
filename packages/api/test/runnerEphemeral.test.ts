import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { existsSync, chmodSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { connect as openSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { rootRunner, unprivileged } from '../../../test/helpers/unprivilegedFixture.js';
import { openRunnerChannel } from '@propr/core';
import { joinInstance, runDialOutRunner, dialOutStateDir } from '../../cli/src/commands/runnerDialOutCommands.js';
import { ProcessRunnerBackend } from '../../cli/src/runner/processBackend.js';
import { runnerKeyPath } from '../../cli/src/runner/joinConfig.js';
import { TestInstance, eventually } from '../../cli/src/runner/testing/testInstance.js';
import { FAST_DIAL, cleanups, configDir, directory, installDialOutHarness, secretEnvironment, service, spec, startApi } from './runnerDialOutHarness.js';

// The agent image supplies this fixed executable and the node user; a root-run
// host test need not have the image installed. Translate only that exact launch
// to a real unprivileged OS process. Never substitute a pass-through shim or
// run the requested command as root if the privilege drop fails.
const imageLauncher = '/usr/local/bin/su-exec';
if (rootRunner && !existsSync(imageLauncher)) {
    const spawn = childProcess.spawn;
    const replacement = mock.method(childProcess, 'spawn', (file: string, args: string[] | SpawnOptions = [], options: SpawnOptions = {}) => {
        if (file !== imageLauncher) return Array.isArray(args) ? spawn(file, args, options) : spawn(file, args);
        assert.ok(Array.isArray(args) && args[0] === 'node' && args[1], 'expected the agent-image node launcher');
        const [program, argv] = unprivileged(args[1], ...args.slice(2));
        return spawn(program, argv, options);
    });
    syncBuiltinESMExports();
    after(() => { replacement.mock.restore(); syncBuiltinESMExports(); });
}

installDialOutHarness();

async function job(allowlist = false) {
    const api = await startApi();
    const { enrolment: { token } } = await service.provisionRunner({ id: 'job', name: 'Job', kind: 'ephemeral', providerPlugin: 'jobs' });
    const joined = await joinInstance({ configDir, instanceUrl: api.url, token, ephemeral: true, log: () => {} });
    assert.equal(existsSync(runnerKeyPath(configDir)), false);
    const running = runDialOutRunner({
        ...joined, stateDir: dialOutStateDir(configDir, joined.config),
        backend: new ProcessRunnerBackend(allowlist), graceMs: 2000, spoolCapBytes: 1024 * 1024,
        leaseCheckMs: 10, drainCheckMs: 40, handleSignals: false, dialOut: FAST_DIAL, log: () => {},
        onConnector: connector => cleanups.push(() => connector.stop()),
    });
    await eventually(() => api.hub.hasSession('job'));
    const connect = async (autoAck = true) => {
        const channel = await openRunnerChannel('job', { directory, environment: secretEnvironment });
        const instance = new TestInstance(channel, { autoAck });
        assert.equal((await instance.hello).ephemeral, true);
        return instance;
    };
    const workdir = mkdtempSync(join(tmpdir(), 'propr-job-'));
    chmodSync(workdir, 0o777);
    cleanups.push(() => rmSync(workdir, { recursive: true, force: true }));
    const direct = { ...spec, workspace: { mode: 'none' as const }, entrypoint: '/bin/bash', workdir };
    return { connect, direct, running, api };
}

test('one direct job dials out, replays output, collects files, refuses reuse and exits on release', { timeout: 15000 }, async () => {
    const { connect, direct, running, api } = await job();
    const first = await connect(false);
    const report = await first.request<'capabilities'>({ op: 'capabilities' });
    assert.equal(report.limit, 1);
    assert.equal(report.restrictedNetwork, false);
    const runId = 'single';
    const skill = join(direct.workdir, 'skill');
    const result = join(direct.workdir, 'result');
    const secret = join(direct.workdir, 'secret');
    symlinkSync(result, secret);
    const start = {
        op: 'start' as const, runId,
        spec: { ...direct, args: ['-c', 'set -e; test "$(id -u)" != 0; test -z "$PROPR_RUNNER_TOKEN$PROPR_WORKSPACE_GIT_TOKEN"; cat skill | tee result; sleep .3; echo done'],
            env: ['PROPR_WORKSPACE_GIT_TOKEN', 'PROPR_RUNNER_TOKEN'].map((name, order) => ({ name, value: 'private', order })) },
        files: [{ path: skill, purpose: 'skill' as const, contentBase64: Buffer.from('ready').toString('base64') }],
    };
    await first.request<'start'>(start);
    await first.waitFor(() => first.output(runId) === 'ready');
    first.channel.close();
    const second = await connect();
    await second.waitFor(() => second.runEvents(runId).some(e => e.kind === 'lifecycle' && e.state === 'exited'));
    assert.equal(second.output(runId), 'readydone\n');
    const collected = await second.request<'collect'>({ op: 'collect', runId, files: [result, secret] });
    assert.equal(collected.files[0].contentBase64, start.files[0].contentBase64);
    assert.equal(collected.files[1].contentBase64, null);
    await assert.rejects(second.request<'start'>({ ...start, runId: 'again' }), /already consumed/);
    await second.request<'remove'>({ op: 'remove', runId });
    await running;
    await eventually(() => !api.hub.hasSession('job'));
});

for (const { runId, script, exitCode } of [
    { runId: 'background', script: 'sleep 60 & echo done', exitCode: 0 },
    {
        runId: 'new-session',
        // Wait for setsid before exiting so the group kill cannot close this pipe.
        script: `setsid bash -c 'touch ready; exec sleep 5' &
            while [ ! -e ready ]; do sleep .01; done
            echo done; echo diagnostic >&2; exit 7`,
        exitCode: 7,
    },
]) {
    test(`direct job reports launcher exit promptly with inherited pipes (${runId})`, { timeout: 15000 }, async () => {
        const { connect, direct, running } = await job();
        const instance = await connect();
        await instance.request<'start'>({ op: 'start', runId, spec: { ...direct, args: ['-c', script] }, files: [] });
        await instance.waitFor(() => instance.runEvents(runId).some(e =>
            e.kind === 'lifecycle' && e.state === 'exited' && e.exitCode === exitCode), 2000, 'launcher exit');
        assert.equal(instance.output(runId), 'done\n');
        if (runId === 'new-session') assert.equal(instance.output(runId, 'stderr'), 'diagnostic\n');
        await instance.request<'remove'>({ op: 'remove', runId });
        await running;
    });
}

test('lease expiry kills the direct process and ends the session without a remove request', { timeout: 15000 }, async () => {
    const { connect, direct, running } = await job(true);
    const instance = await connect();
    assert.equal((await instance.request<'capabilities'>({ op: 'capabilities' })).restrictedNetwork, true);
    await instance.request<'start'>({ op: 'start', runId: 'lost', spec: {
        ...direct, network: { ...direct.network, policy: { mode: 'restricted', allow: [], privateAddressAllow: [] } }, args: ['-c', 'echo $$; exec sleep 60'],
    }, files: [] });
    await instance.waitFor(() => !!instance.output('lost'));
    const pid = Number(instance.output('lost'));
    assert.ok(pid > 0);
    const { port } = await instance.request<'open-forward'>({ op: 'open-forward', runId: 'lost', forwardId: 'mcp', port: 0 });
    const socket = openSocket(port, '127.0.0.1');
    cleanups.push(() => { socket.destroy(); });
    socket.write('GET /api/mcp');
    await instance.waitFor(() => instance.forwards.some(frame => frame.action === 'data'));
    assert.equal(instance.forwards.find(frame => frame.action === 'data')?.dataBase64, Buffer.from('GET /api/mcp').toString('base64'));
    socket.end();
    // Let the forward finish starting before testing expiry on a short lease.
    await instance.request<'renew-lease'>({ op: 'renew-lease', runId: 'lost', leaseMs: 100 });
    await running;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(instance.reaped[0].runId, 'lost');
});
