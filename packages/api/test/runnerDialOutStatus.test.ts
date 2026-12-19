import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openRunnerChannel, recordRunnerReportedHost, setAgentRunnerDefinitions, setProcessRunnerSessionHub } from '@propr/core';
import { runDialOutRunner, dialOutStateDir } from '../../cli/src/commands/runnerDialOutCommands.js';
import { DockerSimulator } from '../../cli/src/runner/testing/dockerSimulator.js';
import { TestInstance, eventually } from '../../cli/src/runner/testing/testInstance.js';
import type { DialOutConnector } from '../../cli/src/runner/dialOut.js';
import { createRunnerOperations } from '../services/runnerOperations.js';
import {
    FAST_DIAL, IMAGE, cleanups, configDir, database, directory, enrolledRunner, installDialOutHarness, secretEnvironment, spec, startApi,
} from './runnerDialOutHarness.js';

installDialOutHarness();

test('status and Test connection do not take over a separate worker’s live runner channel', async () => {
    const api = await startApi();
    const joined = await enrolledRunner(api);
    const simulator = new DockerSimulator();
    simulator.images.set(IMAGE, 'amd64');
    let connector!: DialOutConnector;
    let release!: () => void;
    let creating = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    simulator.beforeCreate = async () => { creating = true; await gate; };
    const running = runDialOutRunner({
        config: joined.config, key: joined.key, stateDir: dialOutStateDir(configDir, joined.config),
        spoolCapBytes: 1024 * 1024, graceMs: 60_000, backend: simulator, log: () => undefined,
        handleSignals: false, dialOut: FAST_DIAL, onConnector: created => { connector = created; },
        sampleIntervalMs: 0, leaseCheckMs: 20,
    });
    cleanups.push(async () => { release(); connector?.stop(); await running; });

    const definition = {
        id: 'portable', kind: 'remote', enabled: true,
        settings: { PROPR_REMOTE_RUNNER_ID: 'laptop', AGENT_CONTAINER_CPU_LIMIT: '2', AGENT_CONTAINER_MEMORY_LIMIT: '2g' },
    };
    setAgentRunnerDefinitions([definition]);
    cleanups.push(() => setAgentRunnerDefinitions([]));

    await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
    // Until the API publishes its local hub below, the worker side can only reach it over its internal WebSocket.
    const channel = await openRunnerChannel('laptop', { directory, environment: secretEnvironment });
    cleanups.push(() => channel.close());
    const worker = new TestInstance(channel);
    await worker.hello;
    setProcessRunnerSessionHub(api.hub);
    cleanups.push(() => setProcessRunnerSessionHub(undefined));

    const operations = createRunnerOperations({
        database,
        overrides: {
            readDefinitions: async () => [definition], readAgents: async () => [], readAdmission: async () => undefined,
            packages: async () => new Map(),
        },
    });
    await recordRunnerReportedHost(database, 'laptop', { cpus: 8, memoryBytes: 16 * 1024 ** 3 });
    const started = worker.request<'start'>({ op: 'start', runId: 'status-overlap', spec, files: [] });
    void started.catch(() => undefined);
    await eventually(() => creating, 5_000, 'the in-flight start');
    const status = (await operations.list()).find(runner => runner.id === definition.id);
    assert.equal(status?.connection, 'connected');
    assert.equal(status.limits.inferred, 4);
    assert.equal(channel.closed, false, 'status leaves the worker channel open');

    const check = await operations.testConnection(definition.id);
    assert.equal(check.ok, true);
    assert.match(check.detail, /^Runner laptop is connected\. Protocol compatibility, image readiness, and available slots were not checked\.$/);
    assert.equal(channel.closed, false, 'Test connection leaves the worker channel open');
    release();
    let finished = false;
    void started.then(() => { finished = true; }, () => { finished = true; });
    await eventually(() => finished, 5_000, 'the original start reply');
    await started;
    await worker.request<'remove'>({ op: 'remove', runId: 'status-overlap' });
    assert.deepEqual(worker.violations, []);
});
