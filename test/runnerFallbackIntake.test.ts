/** Worker intake across a real loopback dial-out session. Only the engine, agent
 * account and instance configuration are fixtures: no Docker socket or provider. */
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { AgentConfig, AgentRegistry } from '@propr/core';
import { runDialOutRunner, dialOutStateDir } from '../packages/cli/src/commands/runnerDialOutCommands.js';
import { DockerSimulator } from '../packages/cli/src/runner/testing/dockerSimulator.js';
import { eventually } from '../packages/cli/src/runner/testing/testInstance.js';
import type { DialOutConnector } from '../packages/cli/src/runner/dialOut.js';
import { probeRunnerAgentImage } from '../packages/core/src/runners/runnerChannelClient.js';
import {
    FAST_DIAL, IMAGE, cleanups, configDir, directory, enrolledRunner, installDialOutHarness, rawSession, secretEnvironment, service, startApi,
} from '../packages/api/test/runnerDialOutHarness.js';
import { admin } from '../packages/api/test/runnerTestHelpers.js';

const core = await import('@propr/core');
let agents: AgentConfig[] = [];
const connectedReads: string[] = [];
const probes: string[] = [];
// Production runner selection, readiness and image checks; route directory and probe I/O
// into this instance instead of the worker's process-global Redis and system credentials.
await mock.module('@propr/core', { namedExports: {
    ...core,
    loadAgents: async () => agents, loadSyntheticAgents: async () => [],
    loadSettings: async () => ({ default_agent_alias: agents[0].alias }),
    checkRemoteRuntimeReadiness: (agent: AgentConfig, kind: string, env: NodeJS.ProcessEnv, deps: { runnerId: string }) =>
        core.checkRemoteRuntimeReadiness(agent, kind, env, {
            ...deps,
            remoteRunnerConnected: async id => { connectedReads.push(id); return Boolean(await directory.lookup(id)); },
            probeRemoteRunnerImage: (id, image) => { probes.push(id); return probeRunnerAgentImage(id, image, { directory, environment: secretEnvironment, probeTimeoutMs: 5_000 }); },
            recordRemoteRunnerImageStatus: async () => {}, remoteRunnerImageStatus: async () => undefined,
        }),
} });
await mock.module('../packages/api/services/agentCredentialStore.js', { namedExports: {
    readStoredAgentAuth: async () => ({ status: 'ready' }),
} });
const { checkWorkerIntakeReadiness } = await import('../src/workerIntakeReadiness.js');
installDialOutHarness();

test('the worker stays ready with an offline or revoked first runner, or with only a different agent runnable', async () => {
    const api = await startApi();
    const first = await enrolledRunner(api, 'portable');
    const session = await rawSession(api.url, first);
    await eventually(async () => Boolean(await directory.lookup('portable')), 5_000, 'preferred runner online');
    session.client.end();
    session.socket.terminate();
    await eventually(async () => !await directory.lookup('portable'), 5_000, 'preferred runner offline');
    const joined = await enrolledRunner(api, 'server');
    const simulator = new DockerSimulator();
    simulator.images.set(IMAGE, 'amd64');
    let connector: DialOutConnector | undefined;
    const running = runDialOutRunner({
        config: joined.config, key: joined.key, stateDir: dialOutStateDir(configDir, joined.config),
        backend: simulator, log: () => undefined, handleSignals: false, dialOut: FAST_DIAL,
        spoolCapBytes: 1024 * 1024, graceMs: 60_000, onConnector: c => { connector = c; },
        sampleIntervalMs: 0,
    });
    cleanups.push(async () => { connector?.stop(); await running; });
    await eventually(async () => Boolean(await directory.lookup('server')), 5_000, 'healthy runner online');
    core.setAgentRunnerDefinitions(['portable', 'server'].map(id => ({
        id, kind: 'remote', enabled: true, settings: { PROPR_REMOTE_RUNNER_ID: id, PROPR_REMOTE_RUNNER_IMAGE: IMAGE },
    })));
    cleanups.push(() => core.setAgentRunnerDefinitions([]));

    const preferred: AgentConfig = {
        id: 'first', type: 'claude', alias: 'claude', enabled: true, dockerImage: IMAGE,
        configPath: '/fixture/claude', supportedModels: ['test-model'], defaultModel: 'test-model', runtime: ['portable', 'server'],
    };
    agents = [preferred];
    const registry = {
        getAgentByAlias: () => ({ config: agents[0] }),
        getOperationalStatus: () => ({ unifiedAgentImage: { status: 'ready' } }),
    } as unknown as AgentRegistry;
    const check = () => checkWorkerIntakeReadiness(registry);
    assert.equal(await check(), 'ready', 'a disconnected preferred runner must not hide a connected second runner');
    assert.deepEqual(connectedReads.splice(0), ['portable', 'server']);
    assert.deepEqual(probes.splice(0), ['server']);
    await service.revokeRunner(admin, 'portable');
    assert.equal(await check(), 'ready', 'a revoked preferred runner must not stop intake either');
    assert.deepEqual(probes.splice(0), ['server']);

    agents = [{ ...preferred, runtime: ['portable'] }];
    assert.equal(await check(), 'runtime_unavailable', 'negative control: no runnable agent');
    agents.push({ ...preferred, id: 'other', type: 'codex', alias: 'codex', runtime: ['server'] });
    assert.equal(await check(), 'ready', 'an unrelated healthy agent keeps instance intake open');
    assert.deepEqual(probes.splice(0), ['server']);
});
