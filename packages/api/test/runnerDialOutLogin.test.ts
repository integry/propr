import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openRunnerChannel, openRunnerLoginChannel, RemoteRunnerRuntime, type RemoteLoginRequest } from '@propr/core';
import { runDialOutRunner, dialOutStateDir } from '../../cli/src/commands/runnerDialOutCommands.js';
import { DockerSimulator } from '../../cli/src/runner/testing/dockerSimulator.js';
import { TestInstance, eventually } from '../../cli/src/runner/testing/testInstance.js';
import type { DialOutConnector } from '../../cli/src/runner/dialOut.js';
import { runnerLoginBackend } from '../services/agentLoginRemote.js';
import {
    FAST_DIAL, IMAGE, cleanups, configDir, directory, enrolledRunner, installDialOutHarness, rawSession,
    secretEnvironment, service, spec, startApi,
} from './runnerDialOutHarness.js';

installDialOutHarness();

const request = (): RemoteLoginRequest => ({
    agentType: 'codex', command: ['codex', 'login'], directories: ['/home/node/.codex'], signal: new AbortController().signal,
});

test('a separately connected interactive login completes while the worker keeps its own stream active', async () => {
    const api = await startApi();
    const joined = await enrolledRunner(api);
    const simulator = new DockerSimulator();
    simulator.images.set(IMAGE, 'amd64');
    let connector!: DialOutConnector;
    const running = runDialOutRunner({
        config: joined.config, key: joined.key, stateDir: dialOutStateDir(configDir, joined.config),
        spoolCapBytes: 1024 * 1024, graceMs: 60_000, backend: simulator, log: () => undefined,
        handleSignals: false, dialOut: FAST_DIAL, onConnector: created => { connector = created; },
        sampleIntervalMs: 0, leaseCheckMs: 20,
    });
    cleanups.push(async () => { connector?.stop(); await running; });
    await eventually(() => api.hub.hasSession('laptop'), 5_000, 'runner session');
    // Both clients use the signed internal channels over this synthetic API; no actual Docker or account.
    const options = { directory, environment: secretEnvironment };
    const workerChannel = await openRunnerChannel('laptop', options);
    cleanups.push(() => workerChannel.close());
    const worker = new TestInstance(workerChannel);
    await worker.hello;
    const run = await worker.request<'start'>({ op: 'start', runId: 'running-task', spec, files: [] });
    assert.ok(simulator.containers.has(run.container));
    const authorizations: Array<{ runnerId: string; runId: string; ephemeral: boolean }> = [];
    const runtime = new RemoteRunnerRuntime({
        runnerId: 'laptop', environment: secretEnvironment,
        channel: () => Promise.reject(new Error('Interactive login must not use the worker channel')),
        loginChannel: () => openRunnerLoginChannel('laptop', options),
        authorizeRunnerStart: async (runnerId, runId, ephemeral) => {
            await service.authorizeRunnerStart(runnerId, runId, ephemeral);
            authorizations.push({ runnerId, runId, ephemeral });
        },
    });
    cleanups.push(() => runtime.close());
    const backend = runnerLoginBackend(
        { type: 'codex', dockerImage: IMAGE } as Parameters<typeof runnerLoginBackend>[0], secretEnvironment, () => runtime,
        () => [{ runner: { id: 'laptop', kind: 'remote', enabled: true } }] as ReturnType<NonNullable<Parameters<typeof runnerLoginBackend>[3]>>,
    );
    assert.ok(backend);
    const login = await backend.start(request());
    cleanups.push(() => login.close());
    assert.equal(workerChannel.closed, false);
    assert.deepEqual(authorizations.map(entry => ({ runnerId: entry.runnerId, ephemeral: entry.ephemeral })), [{ runnerId: 'laptop', ephemeral: false }]);
    const loginId = authorizations[0].runId;
    assert.notEqual(loginId, run.runId);
    const terminal = [...simulator.containers.values()].find(container => container.name !== run.container);
    assert.ok(terminal);
    let output = '';
    login.onOutput(chunk => { output += chunk; });
    simulator.emit(terminal.name, 'stdout', 'ready for confirmation');
    await eventually(() => output.includes('ready for confirmation'), 5_000, 'interactive login output');
    await login.write('confirm\n');
    simulator.writeFile(terminal.name, '/home/node/.codex/auth.json', '{"fixture":"login completed"}');
    simulator.exit(terminal.name, 0);
    assert.equal(await login.exited, 0);
    assert.equal((await login.readFile('/home/node/.codex/auth.json'))?.toString(), '{"fixture":"login completed"}');
    await login.close();

    simulator.emit(run.container, 'stdout', 'task continued');
    await eventually(() => worker.events.get(run.runId)?.some(message => message.event.kind === 'output') ?? false, 5_000, 'the worker stream to continue');
    assert.equal(worker.events.has(loginId), false);
    assert.equal(workerChannel.closed, false);
    assert.equal((await worker.request<'inspect'>({ op: 'inspect', runId: run.runId })).running, true);
    assert.equal(simulator.containers.has(terminal.name), false);
    await worker.request<'remove'>({ op: 'remove', runId: run.runId });
});

test('an older enrolled runner without login support gets an actionable error, not a primary attachment', async () => {
    const api = await startApi();
    const joined = await enrolledRunner(api);
    await rawSession(api.url, joined);
    let primaryRequests = 0;
    const runtime = new RemoteRunnerRuntime({
        runnerId: 'laptop', environment: secretEnvironment,
        loginChannel: () => openRunnerLoginChannel('laptop', { directory, environment: secretEnvironment }),
        channel: () => { primaryRequests++; return Promise.reject(new Error('Primary path is not a fallback')); },
    });
    cleanups.push(() => runtime.close());
    await assert.rejects(runtime.startLogin(request(), { image: IMAGE }), /does not offer isolated interactive login.*Paste a key or token/);
    assert.equal(primaryRequests, 0);
});
