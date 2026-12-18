import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import knex from 'knex';
import { closeConnection } from '../src/db/connection.js';
import {
    agentCliVersionWarnings,
    describeAgentCliVersionStates,
    isAwaitingWorkerImagePreparation,
} from '../src/agents/agentCliVersionState.js';
import { agentRuntimeEvent, instrumentAgentRuntimeEvents, recordAgentRuntimeEvent } from '../src/agents/agentRuntimeEvent.js';
import { UNIFIED_AGENT_IMAGE_CIRCUIT_COOLDOWN_MS } from '../src/agents/unifiedAgentImageRecovery.js';
import type { AgentRegistryOperationalStatus } from '../src/agents/agentRegistryTypes.js';
import type { Agent, AgentConfig } from '../src/agents/types.js';

after(() => closeConnection());

const codex = (cliVersionResolved: string, overrides: Partial<AgentConfig> = {}): AgentConfig => ({
    id: 'codex-1', type: 'codex', alias: 'codex', enabled: true, dockerImage: 'propr/runtime-agent:old',
    configPath: '/tmp/codex', supportedModels: ['gpt-5.5'], cliVersionType: 'specific', cliVersion: cliVersionResolved,
    cliVersionResolved, ...overrides,
});

function registry(live: AgentConfig[], unifiedAgentImage: AgentRegistryOperationalStatus['unifiedAgentImage']) {
    return {
        getAgentByAlias: (alias: string) => live.map(config => ({ config }) as unknown as Agent).find(agent => agent.config.alias === alias),
        getOperationalStatus: () => ({ unifiedAgentImage }),
    };
}

describe('agent CLI version state', () => {
    test('reports a pending version while runs keep the previous one', () => {
        const states = describeAgentCliVersionStates([codex('0.170.0')], registry([codex('0.171.0')], {
            status: 'unavailable', imageTag: 'propr/agent:bundle-new',
            error: 'Unified agent image propr/agent:bundle-new has not been prepared by the worker', recordedAt: new Date().toISOString(),
        }));
        assert.deepEqual(states, [{
            agentId: 'codex-1', alias: 'codex', type: 'codex', configuredVersion: '0.170.0', effectiveVersion: '0.171.0', status: 'preparing',
        }]);
        const [warning] = agentCliVersionWarnings(states);
        assert.match(warning, /preparing the image for codex CLI 0\.170\.0/);
        assert.match(warning, /Runs keep using codex CLI 0\.171\.0 until it is ready/);
    });

    test('reports ready once the live registry runs the configured version', () => {
        const states = describeAgentCliVersionStates([codex('0.170.0')], registry([codex('0.170.0')], { status: 'ready' }));
        assert.equal(states[0].status, 'ready');
        assert.deepEqual(agentCliVersionWarnings(states), []);
    });

    test('reports a failed preparation with its error and retry time', () => {
        const nextRetryAt = new Date(Date.now() + 60_000).toISOString();
        const states = describeAgentCliVersionStates([codex('0.170.0')], registry([codex('0.171.0')], {
            status: 'unavailable', error: 'npm install failed', recordedAt: new Date().toISOString(), retryCount: 1, nextRetryAt,
        }));
        assert.equal(states[0].status, 'failed');
        assert.equal(states[0].error, 'npm install failed');
        assert.equal(states[0].nextRetryAt, nextRetryAt);
        assert.equal(states[0].automaticRetry, true);
        assert.match(agentCliVersionWarnings(states)[0], /failed \(npm install failed\)/);
    });

    test('a transient open circuit stays automatically recoverable and reports when its cooldown ends', () => {
        const circuitOpenedAt = new Date(Date.now() - 60_000).toISOString();
        const states = describeAgentCliVersionStates([codex('0.170.0')], registry([codex('0.171.0')], {
            status: 'unavailable', error: 'npm install failed', recordedAt: new Date().toISOString(),
            retryCount: 5, circuitBreakerOpen: true, circuitOpenedAt,
        }));
        assert.equal(states[0].status, 'failed');
        assert.equal(states[0].automaticRetry, true);
        assert.equal(states[0].nextRetryAt, new Date(Date.parse(circuitOpenedAt) + UNIFIED_AGENT_IMAGE_CIRCUIT_COOLDOWN_MS).toISOString());
    });

    test('a circuit held open by disk pressure needs an operator and has no retry time', () => {
        const states = describeAgentCliVersionStates([codex('0.170.0')], registry([codex('0.171.0')], {
            status: 'unavailable', error: 'no space left on device', recordedAt: new Date().toISOString(),
            retryCount: 1, circuitBreakerOpen: true, circuitOpenedAt: new Date().toISOString(), operatorActionRequired: true,
        }));
        assert.equal(states[0].status, 'failed');
        assert.equal(states[0].automaticRetry, false);
        assert.equal(states[0].nextRetryAt, undefined);
    });

    test('skips disabled agents and reports no live agent as not in use', () => {
        const states = describeAgentCliVersionStates(
            [codex('0.170.0'), codex('0.170.0', { id: 'off', alias: 'off', enabled: false })],
            registry([], { status: 'unavailable', error: 'has not been prepared by the worker', recordedAt: new Date().toISOString() }),
        );
        assert.equal(states.length, 1);
        assert.equal(states[0].effectiveVersion, null);
        assert.match(agentCliVersionWarnings(states)[0], /cannot start until it is ready/);
    });

    test('excludes the external Dot worker without hiding local image preparation', () => {
        const dot: AgentConfig = {
            id: 'dot-1', alias: 'my-dot-worker', type: 'dot', enabled: true,
            dockerImage: '', configPath: '', supportedModels: ['dot-gpt-6.3-astra'],
        };
        const local = codex('0.170.0', { alias: 'dot' });
        const states = describeAgentCliVersionStates([dot, local], registry([dot], { status: 'ready' }));
        assert.deepEqual(states.map(({ agentId, status }) => ({ agentId, status })), [
            { agentId: local.id, status: 'preparing' },
        ]);
    });

    test('recognises the expected not-yet-prepared errors only', () => {
        assert.equal(isAwaitingWorkerImagePreparation('Unified agent image x has not been prepared by the worker; slot busy'), true);
        assert.equal(isAwaitingWorkerImagePreparation('Agent runtime image for x has not been prepared by the worker'), true);
        assert.equal(isAwaitingWorkerImagePreparation('Docker daemon unavailable'), false);
        assert.equal(isAwaitingWorkerImagePreparation(undefined), false);
    });
});

describe('agent runtime timeline event', () => {
    test('names the version a run used and a still-pending configured version', () => {
        const event = agentRuntimeEvent({ agentAlias: 'codex', agentType: 'codex', cliVersion: '0.171.0', image: 'propr/runtime-agent:old', configuredCliVersion: '0.170.0' });
        assert.equal(event.reason, 'Agent codex ran codex CLI 0.171.0; configured 0.170.0 was still being prepared');
        assert.equal(event.metadata.event, 'agent.runtime');
        assert.equal(agentRuntimeEvent({ agentAlias: 'codex', agentType: 'codex', cliVersion: '0.170.0', image: 'img' }).reason, 'Agent codex ran codex CLI 0.170.0');
    });

    test('instrumentation is idempotent and leaves runs without a task untouched', async () => {
        const calls: unknown[] = [];
        const agent = { config: codex('0.170.0'), executeTask: async (options: unknown) => { calls.push(options); return { success: true } as never; } } as unknown as Agent;
        assert.equal(instrumentAgentRuntimeEvents(instrumentAgentRuntimeEvents(agent)), agent);
        await agent.executeTask({ prompt: 'p' } as never);
        assert.deepEqual(calls, [{ prompt: 'p' }]);
    });

    test('records an event for every run of a task, including repeats with the same runtime', async () => {
        const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
        try {
            await database.schema.createTable('tasks', table => table.string('task_id').primary());
            await database.schema.createTable('task_history', table => {
                table.increments('history_id');
                table.string('task_id');
                table.string('state');
                table.string('timestamp');
                table.text('reason');
                table.text('metadata');
            });
            await database('tasks').insert({ task_id: 'task-1' });
            const config = codex('0.171.0');
            const store = { database, loadAgents: async () => [codex('0.170.0')] };
            const lifecycle = (state: string) => database('task_history').insert({ task_id: 'task-1', state, timestamp: new Date().toISOString(), reason: state, metadata: null });

            await lifecycle('processing');
            await recordAgentRuntimeEvent('task-1', config, store);
            await lifecycle('completed');
            // A later execution of the same task with an identical runtime.
            await lifecycle('processing');
            await recordAgentRuntimeEvent('task-1', config, store);

            const rows = await database('task_history').where({ task_id: 'task-1' }).orderBy('history_id').select('state', 'metadata');
            const runtimeRows = rows.filter(row => row.metadata && JSON.parse(row.metadata).event === 'agent.runtime');
            assert.equal(runtimeRows.length, 2);
            assert.deepEqual(rows.map(row => row.state), ['processing', 'processing', 'completed', 'processing', 'processing']);
            for (const row of runtimeRows) {
                assert.deepEqual(JSON.parse(row.metadata).agentRuntime, {
                    agentAlias: 'codex', agentType: 'codex', cliVersion: '0.171.0', image: 'propr/runtime-agent:old', configuredCliVersion: '0.170.0',
                });
            }
        } finally {
            await database.destroy();
        }
    });
});
