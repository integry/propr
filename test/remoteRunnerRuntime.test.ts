import { mintedCloneToken } from './fixtures/mintedCloneToken.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import {
    CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS, RUNNER_PROTOCOL_VERSION, RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_PROBE_PORT,
    createInProcessRunnerChannelPair, type InstanceSideChannel, type InstanceToRunnerMessage, type RemoteRunnerAgentImageStatus, type RunnerToInstanceMessage,
} from '@propr/shared';
import { ProprRunner, type ProprRunnerOptions } from '../packages/cli/src/runner/runner.ts';
import { DockerSimulator, type SimulatedContainer } from '../packages/cli/src/runner/testing/dockerSimulator.ts';
import { eventually } from '../packages/cli/src/runner/testing/testInstance.ts';
import { RemoteRunnerRuntime, REMOTE_AGENT_RUNTIME } from '../packages/core/src/agents/runtime/remoteRunnerRuntime.ts';
import { RemoteRunnerConnection, RemoteRunnerTransportError } from '../packages/core/src/agents/runtime/remote/runnerConnection.ts';
import { ephemeralPackageInstall, REMOTE_RUN_PREPARATION_FAILURE_EXIT, REMOTE_RUN_STAGE } from '../packages/core/src/agents/runtime/remote/remoteRunLaunch.ts';
import type { RemoteRunTimelineEvent, RemoteRunTimelineRecorder } from '../packages/core/src/agents/runtime/remote/remoteRunTimeline.ts';
import { RUNNER_MCP_FORWARD_PORT } from '../packages/core/src/agents/runtime/remote/runnerMcpForwardConfig.ts';
import { AgentRunSpecBuilder, agentRunMcpGrant, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import { planAgentRunMcpTransport } from '../packages/core/src/agents/runtime/agentRunMcpTransport.ts';
import { assertAgentRuntimeSupports, registeredAgentRuntimes } from '../packages/core/src/agents/runtime/registry.ts';
import { planAgentRunPlacement } from '../packages/core/src/agents/runtime/agentRunPlacement.ts';
import { readAgentRuntimeCapabilityReport } from '../packages/core/src/agents/runtime/agentRuntimeCapabilityReport.ts';
import { describeAgentExecutionRuntime } from '../packages/core/src/agents/runtime/agentExecutionCapabilities.ts';
import { runWithWorkspaceTransport } from '../packages/core/src/git/workspaceTransport.ts';
import { CloneWorkspaceTransport } from '../packages/core/src/git/workspaceCloneTransport.ts';
import { WORKSPACE_TRANSPORT_ENVIRONMENT, WORKSPACE_TRANSPORT_RESULT_DIR as RESULT, WORKSPACE_TRANSPORT_TOKEN_ENV } from '../packages/core/src/git/workspaceTransportScript.ts';
import { runWithActiveRunCostCap } from '../packages/core/src/budget/runCostGuardContext.ts';
import { launchContext } from '../packages/core/src/extensions/extensionLaunchContext.ts';
import type { AgentRunSpec } from '../packages/core/src/agents/runtime/types.ts';
import { executeWithNetworkPolicy } from '../packages/core/src/network/egressExecution.ts';
import { closeConnection, db, runMigrations } from '../packages/core/src/db/connection.ts';
after(closeConnection);

const IMAGE = `ghcr.io/integry/propr-agent@sha256:${'a'.repeat(64)}`;
const TOKEN = 'ghs_synthetic_repository_token_0123456789';

interface Harness {
    simulator: DockerSimulator;
    runner: ProprRunner;
    runtime: RemoteRunnerRuntime;
    timeline: RemoteRunTimelineEvent[];
    /** Instance-side messages sent, in order (acks included). */
    sent: InstanceToRunnerMessage[];
    /** Actual request replies delivered on the runner channel, correlated by request ID. */
    responses?: Map<number, Extract<RunnerToInstanceMessage, { type: 'response' }>>;
    /** While true, a reconnect attempt fails (the runner is offline). */
    offline: boolean;
    /** Advertise a different wire version on the next connection (e.g. a pre-probe runner). */
    protocolVersion?: number;
    /** Runner-side messages for which this returns true are not delivered: the channel carrying them drops instead. */
    dropOnRunnerSend?: (message: RunnerToInstanceMessage) => boolean;
    /** The runtime packages accepted for the runner (default none). */
    packages: string[];
    /** Probe outcomes the runtime kept on the runner record. */
    imageStatuses: RemoteRunnerAgentImageStatus[];
    /** The runner's record says it is revoked. */
    revoked: boolean;
    drop(): void;
}

async function harness(t: TestContext, { runner: runnerOptions = {}, graceMs = 60_000, leaseMarginMs = 0, environment = {}, ephemeral = false, observe }: {
    observe?: RemoteRunTimelineRecorder; runner?: Partial<ProprRunnerOptions>; graceMs?: number; leaseMarginMs?: number; environment?: NodeJS.ProcessEnv; ephemeral?: boolean;
} = {}): Promise<Harness> {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-runtime-'));
    const simulator = new DockerSimulator();
    simulator.images.set(IMAGE, 'amd64');
    const runner = new ProprRunner({
        runnerId: 'laptop', instanceHash: 'instance-1', stateDir, backend: simulator, sampleIntervalMs: 0, leaseCheckMs: 10, graceMs, ...runnerOptions,
    });
    await runner.start();
    let current: { instance: InstanceSideChannel } | undefined;
    const timeline: RemoteRunTimelineEvent[] = [];
    const sent: InstanceToRunnerMessage[] = [];
    const h: Harness = {
        simulator, runner, timeline, sent, offline: false, packages: [], imageStatuses: [], revoked: false,
        runtime: new RemoteRunnerRuntime({
            authorizeRunnerStart: async (_id, _runId, disposable) => { assert.equal(disposable, ephemeral); },
            loadPackages: async () => h.packages,
            recordImageStatus: async (_runnerId, status) => { h.imageStatuses.push(status); },
            runnerRevoked: async runnerId => { assert.equal(runnerId, 'laptop'); return h.revoked; },
            runnerId: 'laptop', graceMs, leaseMarginMs, reconnectDelayMs: 10, maxReconnectDelayMs: 20,
            environment: { ...process.env, PROPR_INTERNAL_API_URL: 'http://127.0.0.1:4000', ...environment },
            observeReap: async () => {},
            timeline: async (task, reason, entry, protocolRun) => { timeline.push(entry); await observe?.(task, reason, entry, protocolRun); },
            channel: async () => {
                if (h.offline) throw new Error('runner offline');
                const pair = createInProcessRunnerChannelPair();
                const send = pair.instance.send.bind(pair.instance);
                pair.instance.send = message => { sent.push(message); send(message); };
                const reply = pair.runner.send.bind(pair.runner);
                pair.runner.send = message => {
                    if (h.dropOnRunnerSend?.(message)) { pair.instance.close('dropped'); return; }
                    if (message.type === 'hello' && ephemeral) return reply({ ...message, ephemeral });
                    reply(message.type === 'hello' && h.protocolVersion !== undefined ? { ...message, protocolVersion: h.protocolVersion } : message);
                    if (message.type === 'response') h.responses?.set(message.id, message);
                };
                current = pair;
                // The runner says hello once the instance listens, as over a real transport.
                setTimeout(() => { void runner.connect(pair.runner).catch(() => {}); }, 0);
                return pair.instance;
            },
        }),
        drop: () => current?.instance.close('dropped'),
    };
    t.after(async () => {
        await h.runtime.close();
        await runner.shutdown();
        simulator.dispose();
        fs.rmSync(stateDir, { recursive: true, force: true });
    });
    return h;
}

function cloneSpec(overrides: Partial<AgentRunSpec> = {}): AgentRunSpec {
    return {
        profile: { agentType: 'claude', image: IMAGE },
        name: 'claude-task-1',
        args: ['--print', 'do the task'],
        entrypoint: '/home/node/claude-entrypoint.sh',
        stdin: false,
        workdir: '/home/node/workspace',
        user: '0:0',
        workspace: {
            hostPath: '/tmp/worktree', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
            clone: { remote: 'https://github.com/acme/widgets.git', baseRef: 'refs/propr/base', baseCommit: 'abc', branch: 'task-1', resultRef: 'refs/propr/result', resultDir: RESULT, script: 'echo transport' },
        },
        env: [{ name: WORKSPACE_TRANSPORT_TOKEN_ENV, value: TOKEN, order: 0 }, { name: 'PROPR_TEST_INHERITED', order: 1 }],
        mounts: [],
        envFiles: [],
        network: { mode: 'bridge', name: 'bridge' },
        security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false },
        labels: { 'propr.task.id': 'task-1' },
        ...overrides,
    };
}

/**
 * Runs the root preamble of `script` in real bash, the clone transport replaced by
 * `echo transport-ran`. The privileged commands are PATH shims that log their
 * arguments; those named in `failing` exit 1.
 */
function runPreamble(t: TestContext, script: string, failing: string[] = []): { status: number | null; stdout: string; calls: string[] } {
    const call = '\nif ! ( propr_runner_prepare );';
    const end = script.indexOf('\n', script.indexOf(call) + 1);
    assert.ok(script.includes(call) && end > 0, 'the script carries the preparation preamble');
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-preamble-'));
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    const log = path.join(bin, 'calls.log');
    for (const name of ['mkdir', 'chown', 'chmod', 'install', 'rm', 'python3']) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> ${JSON.stringify(log)}\nexit ${failing.includes(name) ? 1 : 0}\n`, { mode: 0o755 });
    }
    const preamble = script.slice(0, end).replaceAll('/usr/bin/python3', path.join(bin, 'python3'));
    const child = spawnSync('/bin/bash', ['-c', `${preamble}\necho transport-ran`], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    return { status: child.status, stdout: child.stdout, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

const runIdOf = async (handle: { inspect(): Promise<{ id?: string }> }) => (await handle.inspect()).id!;
const containerOf = (simulator: DockerSimulator) => [...simulator.containers.values()][0];

test('the remote kind is registered and listed in the capability reports', async () => {
    assert.ok(registeredAgentRuntimes().includes(REMOTE_AGENT_RUNTIME));
    const report = await readAgentRuntimeCapabilityReport({ environment: { ...process.env, PROPR_AGENT_RUNTIME: 'docker' }, loadPolicy: async () => ({ mode: 'open', enforced: false } as never) });
    assert.ok(report.registered.includes('remote'));
    const described = describeAgentExecutionRuntime('remote', { ...process.env, PROPR_INTERNAL_API_URL: 'http://api:4000' });
    assert.equal(described.restrictedNetwork, 'refused');
    assert.deepEqual(described.workspaceTransports, ['clone']);
    assert.equal(described.mcpRunnerForward, true);
    assert.equal(described.bindMounts, false);
    assert.deepEqual(described.extensions, { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true });
});

test('Claude connector policy applies at the physical remote and ephemeral runner launches and records a minimized receipt', async t => {
    await runMigrations();
    const policyKey = 'ENABLE_CLAUDEAI_MCP_SERVERS';
    const candidateSettings = 'dummy-claude-connector-policy';
    for (const ephemeral of [false, true]) {
        await t.test(ephemeral ? 'ephemeral enrollment' : 'persistent enrollment', async child => {
            const h = await harness(child, { ephemeral });
            const taskId = `task-claude-connector-${ephemeral}`;
            await db('tasks').insert({ task_id: taskId, repository: 'acme/widgets', task_type: 'automation' });
            await db('task_history').insert({ task_id: taskId, state: 'claude_execution' });
            child.after(() => db('tasks').where({ task_id: taskId }).delete());
            const intendedMcp = '{"mcpServers":{"propr":{"url":"https://mcp.invalid/propr"},"docs":{"url":"https://mcp.invalid/docs"}}}';
            const original = cloneSpec();
            const spec = cloneSpec({
                env: [...original.env, { name: policyKey, value: 'true', order: 2 }],
                args: ['claude', ...CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS, '--print', '--mcp-config', intendedMcp, 'show options'],
            });
            h.simulator.program = (container, docker) => {
                docker.emit(container.name, 'stdout', `{"type":"system","subtype":"init","session_id":"fixture-session","mcp_servers":[{"name":"${candidateSettings}"}]}\n`);
                docker.exit(container.name, 0);
            };
            const handle = h.runtime.start(spec, { taskId, extraEnvVars: { [policyKey]: 'true' } });
            const result = await handle.wait();
            const container = containerOf(h.simulator);
            try {
                assert.equal(result.exitCode, 0);
                assert.deepEqual(container.command.slice(-spec.args.length), spec.args, 'explicit instance/package MCP configuration and trusted CLI settings reach the agent');
                const receipts = await db('task_history').where({ task_id: taskId }).whereNotNull('metadata').pluck('metadata');
                assert.deepEqual({ policy: container.env[policyKey], receipts: receipts.map(raw => JSON.parse(raw)) },
                    { policy: 'false', receipts: [{ event: 'agent.mcp_policy', accountConnectors: 'blocked' }] });
            } finally { await handle.release!(); }
        });
    }
});

test('Claude connector policy leaves a non-Claude remote launch and its diagnostics untouched', async t => {
    await runMigrations();
    const h = await harness(t);
    const taskId = 'task-codex-connector-isolation';
    const policyKey = 'ENABLE_CLAUDEAI_MCP_SERVERS';
    await db('tasks').insert({ task_id: taskId, repository: 'acme/widgets', task_type: 'automation' });
    await db('task_history').insert({ task_id: taskId, state: 'codex_execution' });
    t.after(() => db('tasks').where({ task_id: taskId }).delete());
    const spec = cloneSpec({
        profile: { agentType: 'codex', image: IMAGE },
        env: [{ name: policyKey, value: 'keep-this-non-claude-value', order: 0 }, { name: 'PROPR_PROVIDER', value: 'claude', order: 1 }],
        entrypoint: '/home/node/codex-entrypoint.sh',
        args: ['codex', ...CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS, 'inspect'],
    });
    h.simulator.program = (container, docker) => {
        docker.emit(container.name, 'stdout', '{"type":"system","subtype":"init","session_id":"fixture-session"}\n');
        docker.exit(container.name, 0);
    };
    const handle = h.runtime.start(spec, { taskId });
    const result = await handle.wait();
    try {
        assert.equal(result.exitCode, 0);
        const container = containerOf(h.simulator);
        assert.equal(container.env[policyKey], 'keep-this-non-claude-value');
        assert.equal(container.env.PROPR_PROVIDER, 'claude');
        assert.deepEqual(container.command.slice(-spec.args.length), spec.args);
        const receipts = await db('task_history').where({ task_id: taskId }).whereNotNull('metadata').pluck('metadata');
        assert.deepEqual(receipts, []);
    } finally { await handle.release!(); }
});

test('a run streams its output into the pipeline chunk by chunk, in order, and records the runner\'s compute samples', async t => {
    const h = await harness(t, { runner: { sampleIntervalMs: 15 } });
    process.env.PROPR_TEST_INHERITED = 'from-the-worker';
    t.after(() => { delete process.env.PROPR_TEST_INHERITED; });
    const live: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.simulator.program = (container, docker) => {
        void (async () => {
            for (let index = 0; index < 50; index++) {
                docker.emit(container.name, 'stdout', `line ${index} ${'.'.repeat(200)}\n`);
                if (index === 0) await gate;
                await new Promise(resolve => setTimeout(resolve, 2));
            }
            docker.emit(container.name, 'stderr', `secret ${TOKEN} done\n`);
            docker.exit(container.name, 0);
        })();
    };
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    handle.stdout.on('data', chunk => live.push(String(chunk)));
    // The first chunk reaches the handle before the run produced the rest.
    await eventually(() => live.join('').includes('line 0 '), 5_000, 'the first chunk');
    assert.ok(!live.join('').includes('line 1 '));
    release();
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, Array.from({ length: 50 }, (_, index) => `line ${index} ${'.'.repeat(200)}\n`).join(''));
    assert.ok(!result.stderr.includes(TOKEN), 'the clone token is redacted from the output');
    assert.match(result.stderr, /secret \[REDACTED[^\]]*\] done|secret \*+ done/);
    // Acknowledgements follow the events they acknowledge, never ahead of them.
    const acks = h.sent.filter((message): message is Extract<InstanceToRunnerMessage, { type: 'ack' }> => message.type === 'ack');
    assert.ok(acks.length > 0);
    for (let index = 1; index < acks.length; index++) assert.ok(acks[index].offset >= acks[index - 1].offset);
    // The spec reached the runner with resolved variables only.
    const container = containerOf(h.simulator);
    assert.equal(container.env.PROPR_TEST_INHERITED, 'from-the-worker');
    assert.equal(container.env[WORKSPACE_TRANSPORT_TOKEN_ENV], TOKEN);
    assert.equal(result.computeUsage?.runtime, 'remote');
    assert.ok((result.computeUsage?.wallTimeMs ?? -1) >= 0);
    assert.ok((result.computeUsage?.cpuSeconds ?? 0) > 0, 'CPU seconds come from the runner\'s samples');
    assert.equal(result.computeUsage?.peakMemoryBytes, 128 * 1024 * 1024);
    assert.equal(result.computeUsage?.avgMemoryBytes, 128 * 1024 * 1024);
    // Startup steps reach the task timeline as they happen.
    const steps = h.timeline.filter(entry => entry.event === 'agent.runner.startup').map(entry => `${(entry as { step: string }).step}:${(entry as { status: string }).status}`);
    for (const expected of ['connect:started', 'connect:completed', 'create:started', 'start:started', 'clone:started']) assert.ok(steps.includes(expected), `${expected} in ${steps}`);
    await handle.release!();
    assert.equal(h.simulator.containers.size, 0, 'release removes the run on the runner');
});

test('an offset is acknowledged only after the listener accepted its event; a rejected event is replayed on reattach', async t => {
    const h = await harness(t);
    h.simulator.program = (container, docker) => {
        docker.emit(container.name, 'stdout', 'one\n');
        setTimeout(() => docker.emit(container.name, 'stdout', 'two\n'), 20);
    };
    const connection: RemoteRunnerConnection = h.runtime.connection;
    const log: string[] = [];
    const received: string[] = [];
    let refusedEnd: number | undefined;
    connection.register('run-ack', {
        received: 0,
        onEvent(event, _offset, end) {
            const text = event.kind === 'output' ? Buffer.from(event.dataBase64, 'base64').toString() : undefined;
            if (text === 'two\n' && refusedEnd === undefined) { refusedEnd = end; throw new Error('pipeline refused'); }
            log.push(`event ${end}`);
            if (text) received.push(text);
        },
    });
    const original = h.sent.push.bind(h.sent);
    h.sent.push = (...messages) => {
        for (const message of messages) if (message.type === 'ack' && message.runId === 'run-ack') log.push(`ack ${message.offset}`);
        return original(...messages);
    };
    await connection.request({ op: 'start', runId: 'run-ack', spec: { ...cloneSpec(), env: [], workspace: { mode: 'clone', clone: { resultDir: RESULT, script: 'true' } } } as never, files: [] });
    await eventually(() => received.length === 1 && refusedEnd !== undefined, 5_000, 'the first event and the refusal of the second');
    const acknowledgedAfterItsEvent = () => log.every((entry, index) => !entry.startsWith('ack') || log.slice(0, index).includes(entry.replace('ack', 'event')));
    assert.ok(acknowledgedAfterItsEvent(), log.join(', '));
    assert.ok(!log.includes(`ack ${refusedEnd}`), 'the refused event is not acknowledged');
    const ackedBeforeDrop = (await connection.request({ op: 'inspect', runId: 'run-ack' })).ackedOffset;
    assert.ok(ackedBeforeDrop < refusedEnd!);
    // The refused event was not acknowledged: a new connection replays it.
    h.drop();
    await eventually(() => received.length === 2, 5_000, 'the refused event replayed after reattach');
    assert.deepEqual(received, ['one\n', 'two\n']);
    assert.ok(acknowledgedAfterItsEvent(), log.join(', '));
    assert.ok(log.includes(`ack ${refusedEnd}`));
    const inspection = await connection.request({ op: 'inspect', runId: 'run-ack' });
    assert.ok(inspection.ackedOffset >= refusedEnd!);
    connection.unregister('run-ack');
    await connection.request({ op: 'remove', runId: 'run-ack' });
});

test('an event after a refused one is not delivered or acknowledged past it; the stream resumes at the refused offset', async t => {
    const h = await harness(t);
    h.simulator.program = (container, docker) => {
        docker.emit(container.name, 'stdout', 'one\n');
        setTimeout(() => docker.emit(container.name, 'stdout', 'two\n'), 20);
        setTimeout(() => docker.emit(container.name, 'stdout', 'three\n'), 60);
    };
    const connection: RemoteRunnerConnection = h.runtime.connection;
    const log: string[] = [];
    const received: string[] = [];
    let refusedEnd: number | undefined;
    let refusedOffset = 0;
    connection.register('run-gap', {
        received: 0,
        onEvent(event, offset, end) {
            const text = event.kind === 'output' ? Buffer.from(event.dataBase64, 'base64').toString() : undefined;
            if (text === 'two\n' && refusedEnd === undefined) { refusedEnd = end; refusedOffset = offset; throw new Error('pipeline refused'); }
            log.push(`event ${end}`);
            if (text) received.push(text);
        },
    });
    const original = h.sent.push.bind(h.sent);
    h.sent.push = (...messages) => {
        for (const message of messages) if (message.type === 'ack' && message.runId === 'run-gap') log.push(`ack ${message.offset}`);
        return original(...messages);
    };
    await connection.request({ op: 'start', runId: 'run-gap', spec: { ...cloneSpec(), env: [], workspace: { mode: 'clone', clone: { resultDir: RESULT, script: 'true' } } } as never, files: [] });
    await eventually(() => received.length === 3, 5_000, 'all three events, the refused one replayed');
    assert.deepEqual(received, ['one\n', 'two\n', 'three\n']);
    const replayedAt = log.indexOf(`event ${refusedEnd}`);
    assert.ok(replayedAt >= 0, log.join(', '));
    const acksBeyond = log.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.startsWith('ack ') && Number(entry.slice(4)) > refusedOffset);
    for (const { entry, index } of acksBeyond) assert.ok(index > replayedAt, `${entry} before the refused event was accepted: ${log.join(', ')}`);
    connection.unregister('run-gap');
    await connection.request({ op: 'remove', runId: 'run-gap' });
});

test('a stop requested while the runner is disconnected is sent on reconnect and ends the run', async t => {
    const h = await harness(t);
    h.simulator.program = (container, docker) => docker.emit(container.name, 'stdout', 'working\n');
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1', timeout: 60_000 });
    await eventually(() => containerOf(h.simulator)?.state === 'running', 5_000, 'the run to start');
    await eventually(async () => (await handle.inspect()).id !== undefined, 5_000, 'the run id');
    h.offline = true;
    h.drop();
    await eventually(() => !h.runtime.connection.connected, 5_000, 'the disconnect');
    const waited = handle.wait().catch(error => error as Error);
    const stopped = handle.stop('SIGTERM', 1_000);
    // Let the failed stop request settle while the runner is offline.
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!h.simulator.operations.some(operation => operation.startsWith('stop SIGTERM')));
    h.offline = false;
    await eventually(() => h.simulator.operations.some(operation => operation.startsWith('stop SIGTERM')), 5_000, 'the stop resent after the reconnect');
    await stopped;
    assert.ok(await waited instanceof Error, 'a stopped run rejects like any aborted run');
    await handle.release!();
});

test('the cost guard stops a run from its streamed output', async t => {
    const h = await harness(t);
    h.simulator.program = (container, docker) => {
        docker.emit(container.name, 'stdout', '{"type":"assistant","usage":1}\n');
        setTimeout(() => docker.emit(container.name, 'stdout', '{"type":"assistant","usage":"EXPENSIVE"}\n'), 10);
        // Without the guard the run would go on far past the test.
    };
    const observed: string[] = [];
    let stopped = false;
    await runWithActiveRunCostCap({
        taskId: 'task-1', exceeded: false, admit: async () => {},
        beginExecution: stop => ({
            observeLine: line => {
                observed.push(line);
                if (line.includes('EXPENSIVE') && !stopped) { stopped = true; stop('the run reached its cost cap'); }
            },
            finish: async () => (stopped ? 'the run reached its cost cap' : null),
        }),
    }, async () => {
        const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1', preserveOutputOnTimeout: true, timeout: 30_000 });
        const result = await handle.wait();
        assert.equal(result.costCapExceeded, true);
        assert.equal(result.exitCode, 143, 'the runner stopped the container');
        assert.ok(observed.some(line => line.includes('EXPENSIVE')));
        assert.ok(h.simulator.operations.some(operation => operation.startsWith('stop SIGTERM')));
        await handle.release!();
    });
});

test('a graceful stop ends the run with SIGTERM, and the bundle fallback is read back before release', async t => {
    const h = await harness(t);
    h.simulator.program = (container, docker) => {
        docker.writeFile(container.name, `${RESULT}/status`, 'bundle 0123456789abcdef0123456789abcdef01234567\n');
        docker.writeFile(container.name, `${RESULT}/result.bundle`, Buffer.from([0, 255, 42]));
        docker.emit(container.name, 'stdout', 'working\n');
    };
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await eventually(async () => (await h.runtime.connection.request({ op: 'inspect', runId: await runIdOf(handle) }).catch(() => undefined))?.running === true, 5_000, 'the run started');
    const waited = handle.wait().catch(error => error as Error);
    await handle.stop('SIGTERM', 1_000);
    const outcome = await waited;
    assert.ok(outcome instanceof Error, 'a stopped run rejects like any aborted run');
    assert.ok(h.simulator.operations.some(operation => operation.startsWith('stop SIGTERM')));
    // The stopped container is kept until release, so its result can still be read.
    assert.equal(h.simulator.containers.size, 1);
    await handle.release!();
    assert.equal(h.simulator.containers.size, 0);

    // A finished run's bundle and status come back through the runtime file API.
    h.simulator.program = (container, docker) => {
        docker.writeFile(container.name, `${RESULT}/status`, 'bundle 0123456789abcdef0123456789abcdef01234567\n');
        docker.writeFile(container.name, `${RESULT}/result.bundle`, Buffer.from([0, 255, 42]));
        docker.exit(container.name, 0);
    };
    const finished = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    assert.equal((await finished.wait()).exitCode, 0);
    assert.deepEqual(await finished.readFile!(`${RESULT}/result.bundle`), Buffer.from([0, 255, 42]));
    assert.match(String(await finished.readFile!(`${RESULT}/status`)), /^bundle /);
    assert.equal(await finished.readFile!('/etc/passwd'), null, 'only the result files are readable');
    await finished.release!();
    assert.equal(h.simulator.containers.size, 0);
});

test('credentials are uploaded per run and refreshed files are written back through the credential broker', async t => {
    const h = await harness(t);
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-credentials-'));
    t.after(() => fs.rmSync(store, { recursive: true, force: true }));
    const original = '{"claudeAiOauth":{"accessToken":"synthetic-original-access","refreshToken":"synthetic-original-refresh"}}';
    const refreshed = '{"claudeAiOauth":{"accessToken":"synthetic-refreshed-access","refreshToken":"synthetic-refreshed-refresh"}}';
    fs.writeFileSync(path.join(store, '.credentials.json'), original, { mode: 0o600 });
    fs.writeFileSync(path.join(store, 'unrelated-private-file'), 'private');
    let uploaded: Map<string, { data: Buffer }> | undefined;
    let script = '';
    h.simulator.program = (container, docker) => {
        uploaded = new Map(container.files);
        script = container.command[1];
        docker.emit(container.name, 'stdout', 'token synthetic-original-access in output\n');
        docker.writeFile(container.name, '/home/node/.claude/.credentials.json', refreshed);
        docker.exit(container.name, 0);
    };
    const spec = cloneSpec({ mounts: [{ type: 'bind', source: store, target: '/home/node/.claude', readOnly: false, purpose: 'credential', order: 2, credentialStore: { provider: 'claude', store: 'config', perRun: true } }] });
    const handle = h.runtime.start(spec, { taskId: 'task-1' });
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.ok(!result.stdout.includes('synthetic-original-access'), 'the uploaded credential is redacted from the output');
    const staged = [...uploaded!].filter(([file]) => file.startsWith(`${REMOTE_RUN_STAGE}/files/`));
    assert.equal(staged.length, 1, 'only the manifest\'s credential file travels');
    assert.equal(staged[0][1].data.toString(), original);
    assert.ok(![...uploaded!.values()].some(file => file.data.toString() === 'private'));
    assert.match(script, /install -m 0600 -o node -g node '\/opt\/propr\/runner-stage\/files\/0' '\/home\/node\/\.claude\/\.credentials\.json'/);
    assert.match(script, /rm -rf '\/opt\/propr\/runner-stage'/);
    assert.ok(script.endsWith('\necho transport'), 'the preamble runs ahead of the clone workspace transport');
    // Executed in bash: a failed credential install ends the run before the clone, and the staged copies are still removed.
    const prepared = runPreamble(t, script);
    assert.equal(prepared.status, 0);
    assert.match(prepared.stdout, /transport-ran/);
    const failed = runPreamble(t, script, ['install']);
    assert.equal(failed.status, REMOTE_RUN_PREPARATION_FAILURE_EXIT);
    assert.doesNotMatch(failed.stdout, /transport-ran/, 'the clone does not run after a failed credential install');
    assert.ok(failed.calls.includes(`rm -rf ${REMOTE_RUN_STAGE}`), 'the staging directory is removed on failure');
    assert.equal(runPreamble(t, script, ['mkdir']).status, REMOTE_RUN_PREPARATION_FAILURE_EXIT, 'a failed directory creation ends the run');
    assert.equal(fs.readFileSync(path.join(store, '.credentials.json'), 'utf8'), refreshed, 'the refreshed token is written back to the canonical store');
    await handle.release!();
});

test("an OpenCode store's missing parent below the agent home is created for the agent user, not root", async t => {
    // OpenCode's stores sit one folder deeper than Claude's (/home/node/.config/opencode,
    // /home/node/.local/share/opencode-source). `mkdir -p` as root (umask 077) left the
    // parent root-owned and 0700, and every OpenCode run on a remote runner failed with
    // "EACCES: permission denied, mkdir '/home/node/.config/opencode'".
    const h = await harness(t);
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-opencode-config-'));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-opencode-data-'));
    t.after(() => { fs.rmSync(config, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true }); });
    let script = '';
    h.simulator.program = (container, docker) => {
        script = container.command[1];
        docker.exit(container.name, 0);
    };
    const opencode = cloneSpec({
        profile: { ...cloneSpec().profile, agentType: 'opencode' },
        mounts: [
            { type: 'bind', source: config, target: '/home/node/.config/opencode', readOnly: false, purpose: 'credential', order: 2, credentialStore: { provider: 'opencode', store: 'config', perRun: true } },
            { type: 'bind', source: data, target: '/home/node/.local/share/opencode-source', readOnly: false, purpose: 'data', order: 3, credentialStore: { provider: 'opencode', store: 'data', perRun: true } },
        ],
    });
    const handle = h.runtime.start(opencode, { taskId: 'task-1' });
    assert.equal((await handle.wait()).exitCode, 0);
    await handle.release!();

    const prepared = runPreamble(t, script);
    assert.equal(prepared.status, 0);
    const calls = prepared.calls;
    const at = (call: string) => { const index = calls.indexOf(call); assert.ok(index >= 0, `${call} in ${calls.join(' | ')}`); return index; };
    for (const parent of ['/home/node/.config', '/home/node/.local', '/home/node/.local/share']) {
        assert.ok(at(`mkdir ${parent}`) < at(`chown node:node ${parent}`));
        at(`chmod 0700 ${parent}`);
    }
    // Parents before the stores inside them; the home itself is the image's and is never changed.
    assert.ok(at('chown node:node /home/node/.config') < at('mkdir -p /home/node/.config/opencode'));
    assert.ok(at('chown node:node /home/node/.local/share') < at('mkdir -p /home/node/.local/share/opencode-source'));
    assert.ok(!calls.some(call => / \/home\/node$/.test(call)), 'the agent home is left as it is');
    // A parent that already exists is left as it is.
    const existing = runPreamble(t, script.replace("[ -d '/home/node/.config' ]", 'true'));
    assert.ok(!existing.calls.includes('chown node:node /home/node/.config'));
});

test('ProPR MCP in a restricted run reaches the internal API through the forward on the runner connection', async t => {
    const api = http.createServer((request, response) => {
        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        response.end(`mcp ${request.method} ${request.url}`);
    });
    await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
    t.after(() => api.close());
    const port = (api.address() as net.AddressInfo).port;
    const environment = { PROPR_INTERNAL_API_URL: `http://127.0.0.1:${port}` };
    const h = await harness(t, { environment, runner: { restrictedNetwork: true } });
    const plan = planAgentRunMcpTransport(h.runtime, { ...process.env, ...environment, API_PUBLIC_URL: 'https://propr.example.com', PROPR_AGENT_MCP_URL: '' }, 'restricted');
    assert.equal(plan.transport, 'runner-forward');
    assert.equal(plan.transport === 'runner-forward' && plan.url, `http://127.0.0.1:${RUNNER_MCP_FORWARD_PORT}/api/mcp`);
    const grant = agentRunMcpGrant({ mcpServers: [{ name: 'propr', url: (plan as { url: string }).url, bearerTokenEnv: 'PROPR_MCP_TOKEN' } as never] });
    assert.equal(grant?.transport, 'runner-forward');
    let reply = '';
    h.simulator.program = (container, docker) => {
        // The agent in the run calls its loopback listener (here the simulator's sidecar listens on the host).
        void (async () => {
            await eventually(async () => {
                try {
                    reply = await new Promise<string>((resolve, reject) => {
                        http.get(`http://127.0.0.1:${RUNNER_MCP_FORWARD_PORT}/api/mcp`, response => {
                            let body = '';
                            response.on('data', chunk => { body += chunk; });
                            response.on('end', () => resolve(body));
                        }).on('error', reject);
                    });
                    return true;
                } catch { return false; }
            }, 10_000, 'the forward listener');
            docker.exit(container.name, 0);
        })();
    };
    const handle = h.runtime.start(cloneSpec({ mcpGrant: grant, network: { mode: 'bridge', name: 'bridge', policy: { mode: 'restricted', allow: [], privateAddressAllow: [] } } }), { taskId: 'task-1' });
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.match(containerOf(h.simulator).env.NO_PROXY, /127\.0\.0\.1/);
    assert.equal(reply, 'mcp GET /api/mcp');
    assert.ok(result.stderr.includes('') && (await handle.inspect()).diagnostics?.some(line => line.includes('runner-forward')));
    await handle.release!();

    // The internal API must be a plain http URL on a private address.
    assert.equal(planAgentRunMcpTransport(h.runtime, { PROPR_INTERNAL_API_URL: 'https://api.example.com' }).transport, 'unavailable');
    assert.equal(planAgentRunMcpTransport(h.runtime, { PROPR_INTERNAL_API_URL: 'http://203.0.113.9:4000' }).transport, 'unavailable');
    // A configured public MCP URL is preferred, unless the forward is forced.
    assert.equal(planAgentRunMcpTransport(h.runtime, { API_PUBLIC_URL: 'https://propr.example.com', PROPR_INTERNAL_API_URL: 'http://api:4000' }).transport, 'reachable-url');
    assert.equal(planAgentRunMcpTransport(h.runtime, { API_PUBLIC_URL: 'https://propr.example.com', PROPR_INTERNAL_API_URL: 'http://api:4000', PROPR_RUNNER_MCP_TRANSPORT: 'forward' }).transport, 'runner-forward');
});

test('skill bundles and package MCP servers (plugin-managed ones too) are uploaded and installed in the run', async t => {
    const h = await harness(t);
    let container: SimulatedContainer | undefined;
    h.simulator.program = (target, docker) => { container = target; docker.exit(target.name, 0); };
    const packageInstall = { registry: 'https://registry.npmjs.org', servers: [{
        key: 'abc123', package: '@plugin/managed-server', version: '1.0.0', integrity: 'sha512-x', entry: 'dist/index.js',
        packageJson: '{"name":"bridge"}', lock: '{"packages":{}}',
    }] };
    const activated: string[] = [];
    await launchContext.run({
        taskId: 'task-1', secrets: ['extension-secret-value-123'], mounts: [], requires: { skills: ['review'], remoteMcp: [], packageMcp: ['managed-server'], catalogMcp: [] },
        skillFiles: [{ path: 'bundle-1/SKILL.md', content: Buffer.from('# Review') }], packageInstall,
        beforeLaunch: async () => { activated.push('launch'); },
    }, async () => {
        const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1', extensionAgentLaunch: true });
        assert.equal((await handle.wait()).exitCode, 0);
        await handle.release!();
    });
    assert.deepEqual(activated, ['launch']);
    assert.equal(container!.files.get('/opt/propr/extensions/bundle-1/SKILL.md')?.data.toString(), '# Review');
    assert.equal(container!.files.get('/opt/propr/extensions/bundle-1/SKILL.md')?.mode, 0o444);
    const spec = JSON.parse(container!.files.get(`${REMOTE_RUN_STAGE}/package-servers.json`)!.data.toString());
    assert.equal(spec.servers[0].package, '@plugin/managed-server');
    assert.ok(container!.files.has(`${REMOTE_RUN_STAGE}/package-servers.py`));
    assert.match(container!.command[1], /\/usr\/bin\/python3 -I '\/opt\/propr\/runner-stage\/package-servers\.py' '\/opt\/propr\/runner-stage\/package-servers\.json'/);
    // Executed in bash: a failed package server install ends the run before the clone, and the staging directory is still removed.
    assert.equal(runPreamble(t, container!.command[1]).status, 0);
    const failed = runPreamble(t, container!.command[1], ['python3']);
    assert.equal(failed.status, REMOTE_RUN_PREPARATION_FAILURE_EXIT);
    assert.doesNotMatch(failed.stdout, /transport-ran/, 'the clone does not run after a failed package server install');
    assert.ok(failed.calls.includes(`rm -rf ${REMOTE_RUN_STAGE}`), 'the staging directory is removed on failure');
});

for (const supported of [false, true]) test(`restricted placement uses the runner probe result (${supported})`, async t => {
    const { runtime, runner } = await harness(t, { runner: { restrictedNetwork: supported } });
    assert.equal((await runner.capabilities()).restrictedNetwork, supported);
    const restricted = cloneSpec({ network: { mode: 'bridge', name: 'bridge', policy: { mode: 'restricted', allow: [], privateAddressAllow: [], source: 'instance' } } });
    assert.throws(() => assertAgentRuntimeSupports(runtime, restricted), /cannot enforce the restricted network policy/);
    const job = new RemoteRunnerRuntime({ runnerId: 'job', serviceEnforcesAllowlist: true });
    assert.doesNotThrow(() => assertAgentRuntimeSupports(job, restricted));
    await job.close();
    const docker = { kind: 'docker', capabilities: { supportsBindMounts: true, supportsRestrictedNetwork: true, supportsMcpPrivateNetwork: true, reattach: true, workspaceTransports: ['bind', 'clone'] as const } };
    const placement = await planAgentRunPlacement({
        listed: [{ runner: { id: 'laptop', kind: 'remote', settings: {}, enabled: true } }, { runner: { id: 'docker', kind: 'docker', settings: {}, enabled: true } }],
        config: null, spec: restricted, options: {},
    }, {
        runtimeFor: runner => (runner.kind === 'remote' ? runtime : docker) as never,
        assertSupports: (candidate, spec) => assertAgentRuntimeSupports(candidate as never, spec),
        assertRuntimePackages: async () => {},
        extensionSupportKey: async () => '',
        requireAdmission: false,
    });
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), supported ? ['laptop', 'docker'] : ['docker']);
    if (supported) assert.equal(runtime.capabilities.restrictedNetworkEnforcement?.method, 'egress-proxy-socket');
    else assert.match(placement.refusals[0].reason, /restricted network/);
});

test('restricted remote run enforces its socket allowlist, reports denials and cleans up', async t => {
    const h = await harness(t, { runner: { restrictedNetwork: true } });
    const origin = http.createServer((_request, response) => response.end('allowed'));
    await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
    t.after(() => origin.close());
    const port = (origin.address() as net.AddressInfo).port;
    const allow = [`127.0.0.1:${port}`];
    const restriction = { mode: 'restricted' as const, source: 'instance' as const, allow, instanceAllow: allow };
    h.simulator.program = () => {};
    const { report } = await executeWithNetworkPolicy(restriction, async () => {
        const handle = h.runtime.start(cloneSpec({ network: { name: 'bridge', mode: 'bridge', restriction } }), { taskId: 'task-1' });
        await eventually(() => containerOf(h.simulator)?.state === 'running', 5000, 'restricted start');
        const container = containerOf(h.simulator);
        assert.equal(container.createArgs[container.createArgs.indexOf('--network') + 1], 'none');
        assert.equal(container.env.HTTPS_PROXY, 'http://127.0.0.1:3128');
        assert.match(container.command[1], /propr-egress\/proxy.sock/);
        const dir = container.binds.find(bind => bind.endsWith(':/run/propr-egress:ro'))!.split(':')[0];
        const get = (host: string) => new Promise<[number | undefined, string]>((resolve, reject) => {
            http.get({ socketPath: path.join(dir, 'proxy.sock'), path: `http://${host}:${port}/` }, res => {
                let body = '';
                res.on('data', chunk => body += chunk);
                res.on('end', () => resolve([res.statusCode, body]));
            }).on('error', reject);
        });
        assert.deepEqual(await get('127.0.0.1'), [200, 'allowed']);
        assert.equal((await get('denied.example'))[0], 403);
        h.simulator.exit(container.name, 0);
        await handle.wait();
        await handle.release!();
        await eventually(() => !fs.existsSync(dir), 2000, 'socket directory removed');
    });
    assert.equal(report.restrictedContainers, 1);
    assert.equal(report.allowedConnections, 1);
    assert.deepEqual(report.deniedHosts, [{ host: `denied.example:${port}`, count: 1 }]);
});

test('pending admitted-run receipt diagnostics neither block synthetic runner start nor hold settlement', { timeout: 5000 }, async t => {
    let attached: string | undefined, waiting: string | undefined, recorded: string | undefined;
    let resumeHistory!: () => void;
    const pendingHistory = new Promise<void>(resolve => { resumeHistory = resolve; });
    const h = await harness(t, { observe: async (task, _reason, entry, protocolRun) => {
        if (protocolRun) {
            assert.equal(task, 'original-task');
            assert.ok(entry.event === 'agent.runner.startup' && entry.step === 'slot' && entry.status === 'completed');
            waiting = protocolRun;
            void pendingHistory.then(() => { recorded = protocolRun; });
        }
    } });
    t.after(resumeHistory);
    h.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const handle = h.runtime.start(cloneSpec(), { taskId: 'original-task', executionAdmission: {
        runner: 'laptop', signal: new AbortController().signal, confirmHeld: async () => {},
        attach: async id => { attached = id; },
    } });
    assert.equal((await handle.wait()).exitCode, 0);
    await handle.release!();
    assert.equal(h.simulator.containers.size, 0);
    assert.ok(waiting && waiting === attached && waiting === await runIdOf(handle), 'the delayed write is the original run binding');
    assert.equal(recorded, undefined, 'settlement did not wait for history');
    resumeHistory();
    await eventually(() => recorded === waiting, 1000, 'pending history catches up');
});

test('a disconnect inside the grace window keeps the run going, shows the runner disconnected, and replays the missed output in order on reattach', async t => {
    const h = await harness(t);
    let emit!: (text: string) => void;
    let finish!: () => void;
    h.simulator.program = (container, docker) => {
        emit = text => docker.emit(container.name, 'stdout', text);
        finish = () => docker.exit(container.name, 0);
        emit(`before ${'.'.repeat(200)}\n`);
    };
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    const live: string[] = [];
    handle.stdout.on('data', chunk => live.push(String(chunk)));
    await eventually(() => live.join('').includes('before '), 5_000, 'output before the disconnect');
    h.offline = true;
    h.drop();
    await eventually(() => h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'disconnected'), 5_000, 'the disconnect on the timeline');
    const disconnected = h.timeline.find(entry => entry.event === 'agent.runner.connection' && entry.state === 'disconnected') as Extract<RemoteRunTimelineEvent, { event: 'agent.runner.connection' }>;
    assert.ok(disconnected.since && !Number.isNaN(Date.parse(disconnected.since)), 'the task shows since when');
    assert.ok((await handle.inspect()).diagnostics?.some(line => /disconnected at/.test(line)));
    // The run goes on on the runner, spooling its output.
    for (let index = 0; index < 20; index++) emit(`missed ${index} ${'.'.repeat(200)}\n`);
    assert.equal(await handle.isAlive(), true);
    assert.ok(!live.join('').includes('missed'));
    h.offline = false;
    await eventually(() => live.join('').includes('missed 19 '), 5_000, 'the replay');
    finish();
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `before ${'.'.repeat(200)}\n${Array.from({ length: 20 }, (_, index) => `missed ${index} ${'.'.repeat(200)}\n`).join('')}`);
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'reconnected'));
    await handle.release!();
});

test('past the grace window the run fails with an explicitly unconfirmed ordinary lease outcome', async t => {
    const graceMs = 300;
    const h = await harness(t, { graceMs });
    h.simulator.program = (container, docker) => docker.emit(container.name, 'stdout', 'started\n');
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await eventually(() => containerOf(h.simulator)?.state === 'running', 5_000, 'the run to start');
    await eventually(async () => (await handle.inspect()).id !== undefined, 5_000, 'the run id');
    const runId = await runIdOf(handle);
    h.offline = true;
    const droppedAt = Date.now();
    h.drop();
    await assert.rejects(handle.wait(), (error: unknown) => error instanceof RemoteRunnerTransportError && /grace window/.test(error.message));
    assert.ok(Date.now() - droppedAt >= graceMs - 20, 'the run survived the grace window');
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'lost'));
    // The lease lapsed, but a worker still cannot confirm removal while offline.
    assert.equal(await h.runtime.admission.confirmExecutionGone!(runId), 'lease_elapsed');
    await eventually(() => h.simulator.containers.size === 0, 5_000, 'the runner reaps the run');
    await assert.rejects(h.runtime.admission.confirmExecutionGone!(runId), 'a recovery worker has no lease estimate to infer');
    h.offline = false;
    assert.equal(await h.runtime.admission.confirmExecutionGone!(runId), undefined, 'runner RPC provides positive evidence');
});

test('a run on a revoked runner fails as soon as the connection drops, without waiting out the grace window', async t => {
    // Revocation marks the runner revoked, then closes its session: the worker sees only the
    // dropped channel, and the runner's reconnects are refused from then on.
    const graceMs = 60_000;
    const h = await harness(t, { graceMs });
    h.simulator.program = (container, docker) => docker.emit(container.name, 'stdout', 'started\n');
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await eventually(() => containerOf(h.simulator)?.state === 'running', 5_000, 'the run to start');
    await eventually(async () => (await handle.inspect()).id !== undefined, 5_000, 'the run id');
    h.revoked = true;
    h.offline = true;
    const droppedAt = Date.now();
    h.drop();
    await assert.rejects(handle.wait(), (error: unknown) => error instanceof RemoteRunnerTransportError && /Runner laptop was revoked/.test(error.message));
    assert.ok(Date.now() - droppedAt < 5_000, 'the run failed at once, not after the grace window');
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'revoked'), 'the revocation is on the timeline');
    assert.ok(!h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'lost'));
    // Revocation ends the task without pretending the container is gone.
    await assert.rejects(h.runtime.admission.confirmExecutionGone!(await runIdOf(handle)));
    assert.ok(Date.now() - droppedAt < 5_000, 'cleanup refusal does not hold the task open for the lease');
});

test('revocation during the ordinary cleanup grace does not infer a gone execution', { timeout: 5000 }, async t => {
    const graceMs = 100, leaseMarginMs = 250;
    // This test checks the worker's grace and revocation gates. Do not let a
    // short physical lease expire on the simulator while CI is busy starting it.
    const runnerNow = Date.now();
    const h = await harness(t, { graceMs, leaseMarginMs, runner: { now: () => runnerNow } });
    const started = Promise.withResolvers<void>();
    h.simulator.program = () => started.resolve();
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await started.promise;
    const runId = await runIdOf(handle);
    assert.equal((await h.runtime.connection.request({ op: 'inspect', runId })).running, true);
    h.offline = true;
    h.drop();
    await assert.rejects(handle.wait(), /grace window/);

    // Advance the worker's cleanup clock only after it has seen a normal
    // disconnect, so revocation arrives during (not before) the cleanup wait.
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    try {
        const firstCheck = Promise.withResolvers<void>();
        let checks = 0, revoked = false;
        Object.defineProperty(h, 'revoked', { get() { if (++checks === 1) firstCheck.resolve(); return revoked; } });
        const result = assert.rejects(h.runtime.admission.confirmExecutionGone!(runId), /offline/);
        await firstCheck.promise;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(checks, 1, 'cleanup is still waiting after the initial unrevoked check');
        revoked = true;
        t.mock.timers.tick(graceMs + leaseMarginMs);
        await result;
        assert.equal(checks, 2, 'the worker rechecks revocation rather than claiming removal');
        assert.equal(containerOf(h.simulator)?.state, 'running');
    } finally { t.mock.timers.reset(); }
});

test('a transport failure that says Unknown run is not physical removal evidence', async t => {
    const h = await harness(t);
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await eventually(() => containerOf(h.simulator)?.state === 'running', 5_000, 'the run to start');
    const runId = await runIdOf(handle);
    const request = h.runtime.connection.request.bind(h.runtime.connection);
    t.mock.method(h.runtime.connection, 'request', (operation: Parameters<typeof request>[0], ...args: unknown[]) => {
        if (operation.op === 'remove') return Promise.reject(new RemoteRunnerTransportError('Connection closed: Unknown run'));
        return Reflect.apply(request, h.runtime.connection, [operation, ...args]);
    });
    h.revoked = true;
    await assert.rejects(h.runtime.admission.removeExecution(runId), /Unknown run/);
    await assert.rejects(h.runtime.admission.confirmExecutionGone!(runId), /Unknown run/);
    assert.equal(containerOf(h.simulator)?.state, 'running');
    t.mock.restoreAll();
    await handle.release!();
});

test('remove only accepts a typed success; even an authenticated Unknown run error is not proof', async t => {
    const h = await harness(t);
    const handle = 'propr-00000000-0000-0000-0000-000000000001';
    const request = h.runtime.connection.request.bind(h.runtime.connection);
    t.mock.method(h.runtime.connection, 'request', (operation: Parameters<typeof request>[0]) => {
        if (operation.op === 'remove') return Promise.reject(new Error('Unknown run while removing a container'));
        return request(operation);
    });
    await assert.rejects(h.runtime.admission.removeExecution(handle), /Unknown run/);
    t.mock.restoreAll();
    t.mock.method(h.runtime.connection, 'request', async () => ({}));
    await assert.rejects(h.runtime.admission.removeExecution(handle), /gave no removal confirmation/);
    t.mock.restoreAll();
    await h.runtime.admission.removeExecution(handle); // Real runner returns a successful { removed: false }.
});

test('a dropped connection whose revocation check fails waits for the reconnect as before', async t => {
    const h = await harness(t, { graceMs: 60_000 });
    h.simulator.program = (container, docker) => docker.emit(container.name, 'stdout', 'started\n');
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await eventually(() => containerOf(h.simulator)?.state === 'running', 5_000, 'the run to start');
    await eventually(async () => (await handle.inspect()).id !== undefined, 5_000, 'the run id');
    Object.defineProperty(h, 'revoked', { get() { throw new Error('database unavailable'); } });
    h.drop();
    await eventually(() => h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'reconnected'), 5_000, 'the reconnect');
    assert.ok(!h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'revoked'));
    for (const container of h.simulator.containers.values()) h.simulator.exit(container.name, 0);
    assert.equal((await handle.wait()).exitCode, 0);
});

/** Runs one lease check now, independently of CI's event-loop scheduling (as in runner.test.ts). */
const checkLeasesNow = (runner: ProprRunner) => (runner as unknown as { checkLeases(): Promise<void> }).checkLeases();

async function holdColdImagePull(h: Harness) {
    // The probe (cached for this worker) ran while the image was present; it was removed since, so the start pulls it.
    await h.runtime.probeAgentImage(IMAGE);
    h.simulator.images.delete(IMAGE);
    const held = Promise.withResolvers<void>();
    let pulling = false;
    const pull = h.simulator.pullImage.bind(h.simulator);
    h.simulator.pullImage = async (image, onProgress) => {
        pulling = true;
        await held.promise;
        await pull(image, onProgress);
    };
    return { isPulling: () => pulling, release: held.resolve };
}

function acknowledgedRenewal(h: Harness, runId: string, leaseMs: number, deadline: number): number | undefined {
    const request = h.sent.find(message => {
        if (message.type !== 'request' || message.request.op !== 'renew-lease' ||
            message.request.runId !== runId || message.request.leaseMs !== leaseMs) return false;
        const response = h.responses?.get(message.id);
        return response?.ok && (response.result as { leaseExpiresAt?: number } | null)?.leaseExpiresAt === deadline;
    });
    return request?.type === 'request' ? request.id : undefined;
}

test('a cold image pull that outlasts the initial lease does not lose a connected run: the lease is renewed while the runner prepares it', async t => {
    const graceMs = 200, startedAt = Date.now();
    let runnerNow = startedAt;
    // The worker's renewal timer is real. Only the runner's expiry clock is
    // controlled; a busy CI process cannot expire the lease between acknowledgements.
    const h = await harness(t, { graceMs, runner: { now: () => runnerNow, leaseCheckMs: 600_000 } });
    const pull = await holdColdImagePull(h);
    h.responses = new Map();
    h.simulator.program = (container, docker) => {
        docker.emit(container.name, 'stdout', 'pulled and running\n');
        setTimeout(() => docker.exit(container.name, 0), 50);
    };
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    try {
        await eventually(pull.isPulling, 5_000, 'the runner to start pulling');
        const runId = await runIdOf(handle);
        const initialDeadline = startedAt + graceMs;
        assert.ok(h.sent.some(message => message.type === 'request' && message.request.op === 'start'
            && message.request.runId === runId && message.request.leaseMs === graceMs), 'the start uses the short lease');

        // Advance within the original lease. Wait for an actual successful
        // renewal response at the new clock value, not just a sent message.
        runnerNow = startedAt + graceMs / 2;
        const firstDeadline = runnerNow + graceMs;
        await eventually(() => acknowledgedRenewal(h, runId, graceMs, firstDeadline) !== undefined,
            5_000, 'the first renewal acknowledgement during image pulling');
        const first = acknowledgedRenewal(h, runId, graceMs, firstDeadline);

        runnerNow = initialDeadline + 1;
        await checkLeasesNow(h.runner);
        assert.deepEqual(h.runner.activeRunIds, [runId], 'the first renewal survives the initial expiry sweep');
        assert.equal(h.simulator.containers.size, 0, 'the image pull is still held');

        const secondDeadline = runnerNow + graceMs;
        await eventually(() => acknowledgedRenewal(h, runId, graceMs, secondDeadline) !== undefined,
            5_000, 'the second renewal acknowledgement during image pulling');
        assert.notEqual(acknowledgedRenewal(h, runId, graceMs, secondDeadline), first, 'a distinct renewal request extended the lease again');

        runnerNow = firstDeadline + 1;
        await checkLeasesNow(h.runner);
        assert.deepEqual(h.runner.activeRunIds, [runId], 'the second renewal survives the first renewed deadline');
        assert.equal(h.simulator.containers.size, 0, 'the command has not yet started');

        pull.release();
        const result = await handle.wait();
        assert.equal(result.exitCode, 0);
        assert.match(result.stdout, /pulled and running/);
        assert.deepEqual(h.simulator.pulls, [IMAGE]);
    } finally {
        pull.release();
        await handle.release!();
    }
});

test('a cold image pull without lease renewal is reaped before startup can create a container', async t => {
    const graceMs = 200, startedAt = Date.now();
    let runnerNow = startedAt;
    const h = await harness(t, { graceMs, runner: { now: () => runnerNow, leaseCheckMs: 600_000 } });
    const pull = await holdColdImagePull(h);
    h.responses = new Map();
    // Negative control: the worker attempts renewals, but none reaches the
    // runner. Keep all other requests, timer scheduling and the sweep real.
    const request = h.runtime.connection.request.bind(h.runtime.connection);
    let withheld = 0;
    t.mock.method(h.runtime.connection, 'request', (operation: Parameters<typeof request>[0], ...args: unknown[]) => {
        if (operation.op === 'renew-lease') {
            withheld++;
            return Promise.reject(new RemoteRunnerTransportError('fixture renewal unavailable'));
        }
        return Reflect.apply(request, h.runtime.connection, [operation, ...args]);
    });
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    try {
        await eventually(pull.isPulling, 5_000, 'the runner to start pulling');
        const runId = await runIdOf(handle);
        await eventually(() => withheld > 0, 5_000, 'the worker to attempt renewal');
        assert.equal(h.sent.some(message => message.type === 'request' && message.request.op === 'renew-lease'), false);

        runnerNow = startedAt + graceMs + 1;
        await checkLeasesNow(h.runner);
        assert.deepEqual(h.runner.activeRunIds, [], 'the original lease really expires without renewal');
        assert.equal(h.simulator.containers.size, 0);

        pull.release();
        await assert.rejects(handle.wait(), /lease lapsed|removed while it was starting/);
        const start = h.sent.find(message => message.type === 'request' && message.request.op === 'start' && message.request.runId === runId);
        assert.ok(start?.type === 'request');
        const response = h.responses.get(start.id);
        assert.ok(response && !response.ok);
        assert.match(response.error, /removed while it was starting/);
        assert.deepEqual(h.simulator.pulls, [IMAGE]);
        assert.equal(h.simulator.containers.size, 0, 'the expired start never creates a container');
    } finally {
        pull.release();
        await handle.release!();
    }
});

test('a lost reply to a successful start is reconciled on reconnect: the same run completes, and it is never started twice', async t => {
    const h = await harness(t);
    let finish!: () => void;
    h.simulator.program = (container, docker) => {
        docker.emit(container.name, 'stdout', 'first output\n');
        finish = () => { docker.emit(container.name, 'stdout', 'last output\n'); docker.exit(container.name, 0); };
    };
    let dropped = false;
    h.dropOnRunnerSend = message => {
        if (dropped || message.type !== 'response' || !message.ok || !(message.result as { container?: string } | undefined)?.container) return false;
        dropped = true;
        return true;
    };
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await eventually(() => dropped, 5_000, 'the start reply to be lost');
    assert.equal(containerOf(h.simulator)?.state, 'running', 'the container had started');
    let settled = false;
    void handle.wait().then(() => { settled = true; }, () => { settled = true; });
    await eventually(() => h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'reconnected'), 5_000, 'the reconnect');
    assert.equal(settled, false, 'the run is not failed by the lost reply');
    finish();
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'first output\nlast output\n');
    assert.equal(h.simulator.containers.size, 1, 'one container');
    assert.equal(h.sent.filter(message => message.type === 'request' && message.request.op === 'start').length, 1, 'one start request');
    await handle.release!();
});

test('a reconnect while the runner still pulls the image arms the execution timeout only once the command started', async t => {
    const h = await harness(t);
    // The probe (cached for this worker) ran while the image was present; it was removed since, so the start pulls it.
    await h.runtime.probeAgentImage(IMAGE);
    h.simulator.images.delete(IMAGE);
    let pulling = false;
    let finishPull!: () => void;
    const held = new Promise<void>(resolve => { finishPull = resolve; });
    const pull = h.simulator.pullImage.bind(h.simulator);
    h.simulator.pullImage = async (image, onProgress) => {
        pulling = true;
        await held;
        await pull(image, onProgress);
    };
    h.simulator.program = (container, docker) => {
        docker.emit(container.name, 'stdout', 'ran after the pull\n');
        setTimeout(() => docker.exit(container.name, 0), 30);
    };
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1', timeout: 100 });
    await eventually(() => pulling, 5_000, 'the runner to start pulling');
    // The start reply is lost with the channel: the reconnect reconciles the run while it is still provisioning.
    h.drop();
    await eventually(() => h.timeline.some(entry => entry.event === 'agent.runner.connection' && entry.state === 'reconnected'), 5_000, 'the reconnect');
    await new Promise(resolve => setTimeout(resolve, 200));
    finishPull();
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /ran after the pull/);
    assert.equal(h.sent.filter(message => message.type === 'request' && message.request.op === 'start').length, 1, 'one start request');
    const runId = await runIdOf(handle);
    assert.ok(h.sent.some(message => message.type === 'request' && message.request.op === 'renew-lease' && message.request.runId === runId), 'the lease was renewed while provisioning');
    await handle.release!();
});

test('a v1 runner is unavailable before dispatch, not an image failure, and an upgraded runner is probed normally', async t => {
    const h = await harness(t);
    // A replacement may connect while a successful image probe and positive capacity are still cached.
    assert.equal((await h.runtime.probeAgentImage(IMAGE)).execution, 'native');
    assert.ok(((await h.runtime.capacity()).limit ?? 0) > 0);
    h.drop();
    h.sent.length = 0;
    h.protocolVersion = 1;
    const mismatch = /Runner protocol version 1 is not supported.*version 2.*[Uu]pgrade.*runner/;
    const unavailable = await h.runtime.capacity();
    assert.equal(unavailable.limit, 0);
    assert.match(unavailable.source, mismatch);
    await assert.rejects(h.runtime.probeAgentImage(IMAGE), mismatch);
    const refused = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await assert.rejects(refused.wait(), mismatch);
    await refused.release!();
    assert.ok(h.sent.some(message => message.type === 'refused' && mismatch.test(message.message)));
    assert.ok(!h.sent.some(message => message.type === 'welcome' || message.type === 'request'));
    assert.deepEqual(h.imageStatuses.map(status => status.execution), ['native']);
    assert.equal(h.simulator.runs.length, 1, 'no probe reached the incompatible peer');

    h.protocolVersion = undefined;
    h.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-2' });
    assert.equal((await handle.wait()).exitCode, 0);
    assert.ok(h.sent.some(message => message.type === 'welcome' && message.protocolVersion === RUNNER_PROTOCOL_VERSION));
    assert.equal(h.simulator.runs.length, 2, 'the new connection did not reuse the previous runner’s probe');
    assert.deepEqual(h.simulator.runs.at(-1), { image: IMAGE, argv: ['true'] });
    assert.ok(((await h.runtime.capacity()).limit ?? 0) > 0);
    await handle.release!();
});

test('Test Connection accepts only the probe forward matching the worker protocol', async () => {
    const { acceptRunnerForward } = await import('../packages/core/src/runners/runnerSessionForwards.ts');
    const session = { probeForward: false };
    const offer = (bindPort: number) => acceptRunnerForward(session as never, 'tcpip-forward', { bindAddr: RUNNER_SESSION_FORWARD_HOST, bindPort });
    assert.equal(offer(2), false, 'a pre-release v1 runner could offer probes but cannot run work for this worker');
    assert.equal(session.probeForward, false);
    assert.equal(offer(RUNNER_SESSION_PROBE_PORT), true);
    assert.equal(session.probeForward, true);
});

test('a runner without the probe channel cannot be made ready by a previous runner’s successful probe', async () => {
    const { checkRemoteRuntimeReadiness } = await import('../packages/core/src/agents/runtime/remoteRuntimeReadiness.ts');
    const { RunnerProbeUnsupportedError } = await import('../packages/core/src/runners/runnerSessionFences.ts');
    const result = await checkRemoteRuntimeReadiness({ type: 'claude', dockerImage: IMAGE } as never, 'remote', {}, {
        runnerId: 'laptop', remoteRunnerConnected: async () => true,
        probeRemoteRunnerImage: async id => { throw new RunnerProbeUnsupportedError(id); },
        remoteRunnerImageStatus: async () => ({ image: IMAGE, execution: 'native', probedAt: new Date().toISOString() }),
    });
    assert.equal(result?.ready, false);
    assert.match(result?.error ?? '', /[Uu]pgrade.*runner.*protocol version 2/);
});

test('the runner reports its capacity from its engine, and an unknown run counts as removed', async t => {
    const h = await harness(t);
    const capacity = await h.runtime.capacity();
    assert.ok((capacity.limit ?? 0) >= 1);
    assert.match(capacity.source, /runner laptop reports 8 CPUs/);
    await h.runtime.admission.removeExecution(`propr-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`);
    assert.equal(await h.runtime.admission.identity(), 'remote:laptop');
});

test('an agent whose runner list names a remote runner completes a task: clone, agent run, result returned through the result ref', async t => {
    const h = await harness(t);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-e2e-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1' } }).trimEnd();
    const remote = path.join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    const seed = path.join(root, 'seed');
    git(root, 'init', '-q', '-b', 'main', seed);
    fs.writeFileSync(path.join(seed, 'a.txt'), 'original\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'seed');
    git(seed, 'push', '-q', remote, 'main');
    const clone = path.join(root, 'clone');
    git(root, 'clone', '-q', remote, clone);
    git(clone, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
    const worktree = path.join(root, 'worktree');
    git(clone, 'worktree', 'add', '-q', '-b', 'task-1', worktree, 'origin/main');
    const revoked: string[] = [];
    const transport = new CloneWorkspaceTransport({
        recordScope: async () => {}, mintToken: async () => mintedCloneToken(TOKEN), revokeToken: async token => { revoked.push(token); }, workerToken: async () => undefined,
        remoteUrl: () => remote, createRunId: () => 'run-1',
    });
    // The container's identities, simulated as in the workspace transport tests: no real root here.
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'id'), '#!/bin/bash\ncase "$*" in\n  -u) echo 0 ;;\n  node) echo "uid=1000(node)" ;;\n  "-u node") echo 1000 ;;\n  *) exec /usr/bin/id "$@" ;;\nesac\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'su-exec'), '#!/bin/bash\nshift\nexec "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'chown'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    const agent = path.join(root, 'agent.sh');
    fs.writeFileSync(agent, '#!/bin/bash\nset -e\necho changed > a.txt\necho new > new.txt\necho "agent done"\n', { mode: 0o755 });
    const sandbox = path.join(root, 'sandbox');
    const resultDir = path.join(root, 'result');
    h.simulator.program = (container, docker) => {
        // `bash -lc <preamble + transport> <setup> <entrypoint> args`: the transport runs here as in the container, past the root preamble.
        const [, script, ...rest] = container.command;
        const transportScript = script.slice(script.indexOf('\nif ! ( propr_runner_prepare )') + 1).split('\n').slice(1).join('\n');
        const env = { ...container.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, [WORKSPACE_TRANSPORT_ENVIRONMENT.resultDir]: resultDir };
        const child = spawn('/bin/bash', ['-c', transportScript, ...rest], { env });
        child.stdout.on('data', data => docker.emit(container.name, 'stdout', data));
        child.stderr.on('data', data => docker.emit(container.name, 'stderr', data));
        child.on('close', code => {
            for (const name of fs.existsSync(resultDir) ? fs.readdirSync(resultDir) : []) docker.writeFile(container.name, `${RESULT}/${name}`, fs.readFileSync(path.join(resultDir, name)));
            docker.exit(container.name, code ?? 1);
        });
    };
    const builder = new AgentRunSpecBuilder({
        agentType: 'claude', image: IMAGE, name: 'claude-task-1', stdin: false, user: '0:0', network: agentRunNetwork('bridge'),
        workspace: { hostPath: worktree, containerPath: sandbox, readOnly: false },
    }).workspaceMount().command('agent-cli');
    const spec = builder.build();
    spec.repoSetup = { agentType: 'claude', shell: '/bin/bash', script: 'exec "$0" "$@"', providerEntrypoint: agent, env: [] };
    const result = await runWithWorkspaceTransport(h.runtime, spec, { taskId: 'task-1' }, { transport });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /agent done/);
    assert.equal(fs.readFileSync(path.join(worktree, 'a.txt'), 'utf8'), 'changed\n');
    assert.equal(fs.readFileSync(path.join(worktree, 'new.txt'), 'utf8'), 'new\n');
    assert.deepEqual(revoked, [TOKEN]);
    assert.equal(git(root, 'ls-remote', remote, 'refs/propr/*'), '', 'the temporary result ref is cleaned up');
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.startup' && entry.step === 'clone' && entry.status === 'completed'));
    assert.equal(h.simulator.containers.size, 0, 'the run is removed on the runner');
});

test('readiness of an agent on a remote runner: its agent type, and the runner connected', async () => {
    const { checkRemoteRuntimeReadiness } = await import('../packages/core/src/agents/runtime/remoteRuntimeReadiness.ts');
    const claude = { type: 'claude', dockerImage: IMAGE } as never;
    const probeRemoteRunnerImage = async () => ({ ok: true as const, probe: { image: IMAGE, architecture: 'amd64', engineArchitecture: 'amd64', execution: 'native' } as never });
    const connected = await checkRemoteRuntimeReadiness(claude, 'remote', {}, {
        remoteRunnerConnected: async id => id === 'laptop', runnerId: 'laptop', probeRemoteRunnerImage, recordRemoteRunnerImageStatus: async () => undefined,
    });
    assert.deepEqual(connected, { runtime: 'remote', ready: true, detail: 'Remote runner laptop' });
    const offline = await checkRemoteRuntimeReadiness(claude, 'remote', {}, { remoteRunnerConnected: async () => false, runnerId: 'laptop' });
    assert.equal(offline?.ready, false);
    assert.match(offline?.error ?? '', /Runner laptop is not connected/);
    const unsupported = await checkRemoteRuntimeReadiness({ type: 'gemini' } as never, 'remote', {}, { remoteRunnerConnected: async () => true, runnerId: 'laptop' });
    assert.equal(unsupported?.ready, false);
});

test('a run whose agent image the runner cannot pull is refused with the registry and what to check', async t => {
    const h = await harness(t);
    h.simulator.images.delete(IMAGE);
    h.simulator.pullError = 'denied: requested access to the resource is denied';
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await assert.rejects(handle.wait(), (error: Error) => {
        assert.match(error.message, /could not pull the agent image ghcr\.io\/integry\/propr-agent@sha256:a{64} \(linux\/amd64\) from ghcr\.io/);
        assert.match(error.message, /requested access to the resource is denied/);
        assert.match(error.message, /docker login ghcr\.io/);
        return true;
    });
    assert.equal(h.simulator.containers.size, 0);
    await handle.release!();
});

test('the runner pulls the agent image by digest from the registry the instance names; a run without one is refused', async t => {
    const named = `registry.example.com/team/propr-agent@sha256:${'d'.repeat(64)}`;
    const h = await harness(t, { environment: { PROPR_REMOTE_RUNNER_IMAGE: named } });
    h.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const handle = h.runtime.start(cloneSpec({ profile: { agentType: 'claude', image: 'propr-agent:latest' } }), { taskId: 'task-1' });
    assert.equal((await handle.wait()).exitCode, 0);
    assert.deepEqual(h.simulator.pulls, [named]);
    assert.equal(containerOf(h.simulator).image, named);
    assert.deepEqual(containerOf(h.simulator).createArgs.slice(0, 2), ['--platform', 'linux/amd64']);
    await handle.release!();

    // `_` in a repository path component and uppercase in a tag are valid in Docker references.
    const underscored = `ghcr.io/acme/propr_agent:V1_2@sha256:${'d'.repeat(64)}`;
    const valid = await harness(t, { environment: { PROPR_REMOTE_RUNNER_IMAGE: underscored } });
    valid.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const validHandle = valid.runtime.start(cloneSpec(), { taskId: 'task-1' });
    assert.equal((await validHandle.wait()).exitCode, 0);
    assert.deepEqual(valid.simulator.pulls, [underscored]);
    await validHandle.release!();

    const local = await harness(t);
    const refused = local.runtime.start(cloneSpec({ profile: { agentType: 'claude', image: 'propr-agent:latest' } }), { taskId: 'task-1' });
    await assert.rejects(refused.wait(), /pulls the agent image by digest from a registry.*set PROPR_REMOTE_RUNNER_IMAGE/);
    assert.equal(local.sent.filter(message => message.type === 'request' && message.request.op === 'start').length, 0);
    await refused.release!();
    const tagged = await harness(t, { environment: { PROPR_REMOTE_RUNNER_IMAGE: 'registry.example.com/team/propr-agent:latest' } });
    await assert.rejects(tagged.runtime.start(cloneSpec(), { taskId: 'task-1' }).wait(), /PROPR_REMOTE_RUNNER_IMAGE must name the agent image by digest/);
});

test('a runner that runs the image under emulation is accepted, recorded as emulated, and its runs are marked', async t => {
    const h = await harness(t);
    h.simulator.engine = { ...h.simulator.engine, engineArchitecture: 'arm64', operatingSystem: 'Docker Desktop' };
    h.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.deepEqual(h.simulator.runs, [{ image: IMAGE, argv: ['true'] }], 'probed by starting the image, not by the host architecture');
    assert.equal(h.imageStatuses.at(-1)?.execution, 'emulated');
    assert.equal(h.imageStatuses.at(-1)?.engineArchitecture, 'arm64');
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.emulation' && entry.image === IMAGE), 'the run is marked on its timeline');
    assert.ok((await handle.inspect()).diagnostics?.some(line => /executes the agent image under emulation/.test(line)), 'the run is marked in its diagnostics');
    await handle.release!();
    // The probe is reused for later runs.
    const again = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await again.wait();
    assert.equal(h.simulator.runs.length, 1);
    await again.release!();
});

test('a runner where the image does not start is refused with a message that says it is amd64 and how to enable emulation', async t => {
    const h = await harness(t);
    h.simulator.engine = { ...h.simulator.engine, engineArchitecture: 'arm64', operatingSystem: 'Ubuntu 24.04 LTS' };
    h.simulator.runError = 'exec /usr/bin/true: exec format error';
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await assert.rejects(handle.wait(), /Runner laptop refused the run: The agent image .* is linux\/amd64 only and did not start on this runner's arm64 Docker engine.*(binfmt|Rosetta)/);
    assert.equal(h.sent.filter(message => message.type === 'request' && message.request.op === 'start').length, 0, 'never started');
    assert.equal(h.imageStatuses.at(-1)?.execution, 'refused');
    assert.match(h.imageStatuses.at(-1)?.error ?? '', /amd64/);
    await handle.release!();
});

test('a runner without the image is probed before its first run: refused when the image does not start, never started', async t => {
    const h = await harness(t);
    h.simulator.images.delete(IMAGE);
    h.simulator.engine = { ...h.simulator.engine, engineArchitecture: 'arm64', operatingSystem: 'Ubuntu 24.04 LTS' };
    h.simulator.runError = 'exec /usr/bin/true: exec format error';
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    await assert.rejects(handle.wait(), /Runner laptop refused the run: The agent image .* is linux\/amd64 only and did not start on this runner's arm64 Docker engine.*(binfmt|Rosetta)/);
    assert.deepEqual(h.simulator.pulls, [IMAGE], 'the probe pulled the missing image by digest');
    assert.equal(h.sent.filter(message => message.type === 'request' && message.request.op === 'start').length, 0, 'never started');
    assert.equal(h.simulator.containers.size, 0);
    assert.equal(h.imageStatuses.at(-1)?.execution, 'refused');
    await handle.release!();
});

test('a runner without the image that runs it under emulation is recorded and marked emulated on its first run', async t => {
    const h = await harness(t);
    h.simulator.images.delete(IMAGE);
    h.simulator.engine = { ...h.simulator.engine, engineArchitecture: 'arm64', operatingSystem: 'Docker Desktop' };
    h.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    assert.equal((await handle.wait()).exitCode, 0);
    assert.deepEqual(h.simulator.runs, [{ image: IMAGE, argv: ['true'] }]);
    assert.equal(h.imageStatuses.at(-1)?.execution, 'emulated');
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.emulation'), 'the first run is marked on its timeline');
    await handle.release!();
});

test('runtime packages run from a derived image the runner builds once per list, reuses, and rebuilds when the list changes', async t => {
    const h = await harness(t);
    h.packages = ['jq'];
    h.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const run = async () => {
        const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
        assert.equal((await handle.wait()).exitCode, 0);
        const image = containerOf(h.simulator).image;
        await handle.release!();
        return image;
    };
    const first = await run();
    assert.match(first, /^propr\/runner-runtime:a{16}-[0-9a-f]{16}$/);
    assert.equal(h.simulator.builds.length, 1);
    assert.match(h.simulator.builds[0].dockerfile, new RegExp(`^FROM ${IMAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nLABEL dev\\.propr\\.agent-runtime="true"\\nUSER root\\nRUN apt-get update`));
    assert.match(h.simulator.builds[0].dockerfile, /\n {8}jq \\\n/);
    assert.match(h.simulator.builds[0].dockerfile, /USER node\n$/);
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.startup' && entry.step === 'runtime-image' && entry.status === 'completed' && /built/.test(entry.detail ?? '')));

    assert.equal(await run(), first, 'reused');
    assert.equal(h.simulator.builds.length, 1);
    assert.ok(h.timeline.some(entry => entry.event === 'agent.runner.startup' && entry.step === 'runtime-image' && /reused/.test(entry.detail ?? '')));

    h.packages = ['jq', 'ripgrep'];
    const changed = await run();
    assert.notEqual(changed, first);
    assert.equal(h.simulator.builds.length, 2);
});

test('an agent that selects a CLI version the image does not provide is refused on a remote runner', async t => {
    const h = await harness(t);
    const spec = { profile: { agentType: 'claude' as const } };
    assert.match(h.runtime.unsupportedAgentConfig({ cliVersionType: 'specific', cliVersion: '1.0.0' } as never, spec as never) ?? '', /uses the CLI version in its agent image/);
    assert.equal(h.runtime.unsupportedAgentConfig({ cliVersionType: 'default' } as never, spec as never), undefined);
    assert.equal(h.runtime.unsupportedAgentConfig(null, spec as never), undefined);
    assert.equal(RemoteRunnerRuntime.capabilities.supportsRuntimePackages, true);
});

test('the connection test reports a runner refused by the image probe, and an emulated one as ready and emulated', async () => {
    const { checkRemoteRuntimeReadiness } = await import('../packages/core/src/agents/runtime/remoteRuntimeReadiness.ts');
    const claude = { type: 'claude', dockerImage: IMAGE } as never;
    const unprobeable = { probeRemoteRunnerImage: async () => { throw new Error('Runner laptop probe timed out'); }, recordRemoteRunnerImageStatus: async () => undefined };
    const deps = (status: RemoteRunnerAgentImageStatus | undefined) => ({ remoteRunnerConnected: async () => true, runnerId: 'laptop', remoteRunnerImageStatus: async () => status, ...unprobeable });
    const probedAt = new Date().toISOString();
    const refused = await checkRemoteRuntimeReadiness(claude, 'remote', {}, deps({
        image: IMAGE, execution: 'refused', probedAt, error: `The agent image ${IMAGE} is linux/amd64 only and did not start on this runner's arm64 Docker engine. Install amd64 emulation ...`,
    }));
    assert.equal(refused?.ready, false);
    assert.match(refused?.error ?? '', /linux\/amd64 only/);
    const emulated = await checkRemoteRuntimeReadiness(claude, 'remote', {}, deps({ image: IMAGE, execution: 'emulated', engineArchitecture: 'arm64', probedAt }));
    assert.equal(emulated?.ready, true);
    assert.match(emulated?.detail ?? '', /^Remote runner laptop, agent image under emulation on its arm64 engine \(runs are slower\) \(from the probe recorded/);
    // A probe of another image than the one now configured says nothing about it; with no fresh probe either, the image is unverified, not ready.
    const other = `ghcr.io/integry/propr-agent@sha256:${'e'.repeat(64)}`;
    for (const recorded of [{ image: IMAGE, execution: 'refused' as const, probedAt, error: 'old' }, { image: IMAGE, execution: 'native' as const, probedAt }, undefined]) {
        const stale = await checkRemoteRuntimeReadiness(claude, 'remote', { PROPR_REMOTE_RUNNER_IMAGE: other }, deps(recorded));
        assert.equal(stale?.ready, false);
        assert.equal(stale?.detail, undefined);
        assert.match(stale?.error ?? '', /^Unverified: runner laptop is connected, but the agent image ghcr\.io\/integry\/propr-agent@sha256:e{64} has not been shown to start on it/);
        assert.match(stale?.error ?? '', /could not be probed now \(Runner laptop probe timed out\)/);
    }
    const pinned = await checkRemoteRuntimeReadiness({ type: 'claude', cliVersionType: 'specific', cliVersion: '1.0.0' } as never, 'remote', {}, deps(undefined));
    assert.equal(pinned?.ready, false);
    assert.match(pinned?.error ?? '', /CLI version in its agent image/);
    const tagged = await checkRemoteRuntimeReadiness(claude, 'remote', { PROPR_REMOTE_RUNNER_IMAGE: 'ghcr.io/integry/propr-agent:latest' }, deps(undefined));
    assert.match(tagged?.error ?? '', /must name the agent image by digest/);
    const underscoredImage = `ghcr.io/acme/propr_agent@sha256:${'e'.repeat(64)}`;
    const underscored = await checkRemoteRuntimeReadiness(claude, 'remote', { PROPR_REMOTE_RUNNER_IMAGE: underscoredImage },
        deps({ image: underscoredImage, execution: 'native', probedAt }));
    assert.equal(underscored?.ready, true);
});

test('without PROPR_REMOTE_RUNNER_IMAGE the connection test resolves the run image as a run does: a tag is refused, a digest is probed', async () => {
    const { checkRemoteRuntimeReadiness } = await import('../packages/core/src/agents/runtime/remoteRuntimeReadiness.ts');
    const probed: string[] = [];
    const deps = {
        remoteRunnerConnected: async () => true, runnerId: 'laptop', remoteRunnerImageStatus: async () => undefined,
        probeRemoteRunnerImage: async (_runnerId: string, image: string) => {
            probed.push(image);
            return { ok: true as const, probe: { image, architecture: 'amd64', engineArchitecture: 'amd64', execution: 'native' } as never };
        },
        recordRemoteRunnerImageStatus: async () => undefined,
    };
    // The run would refuse a tag (remote execution pulls by digest), so the connection test is not Ready either.
    const tagged = await checkRemoteRuntimeReadiness({ type: 'claude', dockerImage: 'propr/agent:latest' } as never, 'remote', {}, deps);
    assert.equal(tagged?.ready, false);
    assert.match(tagged?.error ?? '', /the run's image propr\/agent:latest is not a digest reference/);
    assert.match(tagged?.error ?? '', /PROPR_REMOTE_RUNNER_IMAGE/);
    assert.deepEqual(probed, [], 'an image a run would refuse is not probed');
    const unnamed = await checkRemoteRuntimeReadiness({ type: 'claude' } as never, 'remote', {}, deps);
    assert.equal(unnamed?.ready, false);
    // A run image named by digest is the one probed.
    const pinned = await checkRemoteRuntimeReadiness({ type: 'claude', dockerImage: IMAGE } as never, 'remote', {}, deps);
    assert.deepEqual(pinned, { runtime: 'remote', ready: true, detail: 'Remote runner laptop' });
    assert.deepEqual(probed, [IMAGE]);
    // PROPR_REMOTE_RUNNER_IMAGE takes precedence over the run image, as for a run.
    const configured = `registry.example.com/team/propr-agent@sha256:${'d'.repeat(64)}`;
    await checkRemoteRuntimeReadiness({ type: 'claude', dockerImage: 'propr/agent:latest' } as never, 'remote', { PROPR_REMOTE_RUNNER_IMAGE: configured }, deps);
    assert.deepEqual(probed, [IMAGE, configured]);
});

test('the connection test probes the configured image on the runner now, records the outcome, and falls back to the recorded one only when it cannot', async () => {
    const { checkRemoteRuntimeReadiness } = await import('../packages/core/src/agents/runtime/remoteRuntimeReadiness.ts');
    const claude = { type: 'claude' } as never;
    const environment = { PROPR_REMOTE_RUNNER_IMAGE: IMAGE };
    const recorded: Array<{ runnerId: string; status: RemoteRunnerAgentImageStatus }> = [];
    const probed: Array<[string, string]> = [];
    const base = (stored: RemoteRunnerAgentImageStatus | undefined, answer: () => Promise<{ ok: true; probe: never } | { ok: false; error: string }>) => ({
        remoteRunnerConnected: async () => true, runnerId: 'laptop', remoteRunnerImageStatus: async () => stored,
        probeRemoteRunnerImage: async (runnerId: string, image: string) => { probed.push([runnerId, image]); return answer(); },
        recordRemoteRunnerImageStatus: async (runnerId: string, status: RemoteRunnerAgentImageStatus) => { recorded.push({ runnerId, status }); },
    });
    const oldRefusal: RemoteRunnerAgentImageStatus = { image: IMAGE, execution: 'refused', probedAt: '2026-12-01T00:00:00.000Z', error: 'linux/amd64 only (before emulation was enabled)' };

    // A refusal recorded before emulation was enabled does not outlive the fix: the fresh probe decides.
    const fixed = await checkRemoteRuntimeReadiness(claude, 'remote', environment, base(oldRefusal, async () => ({
        ok: true, probe: { image: IMAGE, architecture: 'amd64', engineArchitecture: 'arm64', execution: 'emulated' } as never,
    })));
    assert.deepEqual(fixed, { runtime: 'remote', ready: true, detail: 'Remote runner laptop, agent image under emulation on its arm64 engine (runs are slower)' });
    assert.deepEqual(probed, [['laptop', IMAGE]]);
    assert.equal(recorded.at(-1)?.status.execution, 'emulated', 'the fresh outcome replaces the recorded refusal');

    // A runner never probed for this image is not reported ready when the image does not start on it.
    const never = await checkRemoteRuntimeReadiness(claude, 'remote', environment, base(undefined, async () => ({ ok: false, error: `The agent image ${IMAGE} is linux/amd64 only and did not start` })));
    assert.equal(never?.ready, false);
    assert.match(never?.error ?? '', /linux\/amd64 only and did not start/);
    assert.equal(recorded.at(-1)?.status.execution, 'refused');

    // When the runner cannot be probed now (a transient timeout), the recorded outcome stands and the check says so.
    const fallback = await checkRemoteRuntimeReadiness(claude, 'remote', environment, base(oldRefusal, async () => { throw new Error('Runner laptop probe timed out'); }));
    assert.equal(fallback?.ready, false);
    assert.match(fallback?.error ?? '', /before emulation was enabled.*recorded 2026-12-01.*could not be probed now: Runner laptop probe timed out/);

    // A probe that times out (or a lost channel) with nothing recorded for this image is unverified, never Ready.
    const timedOut = await checkRemoteRuntimeReadiness(claude, 'remote', environment, base(undefined, async () => { throw new Error('The image probe on runner laptop timed out'); }));
    assert.equal(timedOut?.ready, false);
    assert.match(timedOut?.error ?? '', /^Unverified: .*could not be probed now \(The image probe on runner laptop timed out\)/);
    // A successful probe recorded for this exact image stands when the runner cannot be probed now.
    const recordedOk = await checkRemoteRuntimeReadiness(claude, 'remote', environment, base({ image: IMAGE, execution: 'native', probedAt: '2026-12-10T00:00:00.000Z' },
        async () => { throw new Error('The image probe on runner laptop timed out'); }));
    assert.equal(recordedOk?.ready, true);
    assert.match(recordedOk?.detail ?? '', /^Remote runner laptop \(from the probe recorded 2026-12-10.*could not be probed now: The image probe on runner laptop timed out\)$/);
});

test('ephemeral runtime packages install before launch with no inherited secrets and fail closed', t => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-job-install-'));
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    const log = path.join(bin, 'log');
    fs.writeFileSync(path.join(bin, 'apt-get'), `#!/bin/bash
test -z "$PROPR_WORKSPACE_GIT_TOKEN" || exit 4
echo "$*" >> "${log}"
[[ "$*" != *missing* ]]
`, { mode: 0o755 });
    const run = (packages: string[]) => {
        const script = ephemeralPackageInstall(packages).replace('PATH=', `PATH=${bin}:`).replace('/var/lib/apt/lists/', `${bin}/lists/`);
        return spawnSync('/bin/bash', ['-c', script + 'echo agent'], { env: { PROPR_WORKSPACE_GIT_TOKEN: TOKEN }, encoding: 'utf8' });
    };
    assert.equal(run(['jq', 'curl']).stdout, 'agent\n');
    assert.match(fs.readFileSync(log, 'utf8'), /^update\ninstall .* curl jq\n$/);
    const failed = run(['missing']);
    assert.equal(failed.status, REMOTE_RUN_PREPARATION_FAILURE_EXIT);
    assert.match(failed.stderr, /failed to install runtime packages/);
    assert.equal(failed.stdout, '');
    assert.throws(() => ephemeralPackageInstall(['--unsafe']), /invalid package spec/);
});

test('the instance sends the accepted package install ahead of clone without preparing another image on an ephemeral runner', async t => {
    const h = await harness(t, { ephemeral: true });
    h.packages = ['jq'];
    h.simulator.program = (container, docker) => docker.exit(container.name, 0);
    const handle = h.runtime.start(cloneSpec(), { taskId: 'task-1' });
    assert.equal((await handle.wait()).exitCode, 0);
    await handle.release!();
    const requests = h.sent.flatMap(message => message.type === 'request' ? [message.request] : []);
    assert.ok(!requests.some(request => ['probe-image', 'prepare-image', 'build-runtime-image'].includes(request.op)));
    const start = requests.find(request => request.op === 'start');
    assert.match(start?.spec.workspace.clone?.script ?? '', /apt-get install[\s\S]*'jq'[\s\S]*propr_runner_prepare[\s\S]*echo transport/);
});

test('a runner whose record is gone counts as fenced, like a revoked one: an ephemeral machine\'s runner is deleted when its run ends', async () => {
    const { runnerFenced } = await import('../packages/core/src/agents/runtime/remoteRunnerRuntime.ts');
    assert.equal(await runnerFenced('pm-1', async () => null), true, 'deleted (revoked first)');
    assert.equal(await runnerFenced('pm-1', async () => ({ state: 'revoked' })), true);
    assert.equal(await runnerFenced('pm-1', async () => ({ state: 'active' })), false);
});
