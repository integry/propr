import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOT_MODEL_ID } from '@propr/shared';
import { isProjectedStockDotAgent, isStockDotAgent, omitUnmodifiedStockDotAgent, projectStockDotAgent } from '../packages/core/src/config/stockDotAgent.js';
import { readDotWorkerConfig } from '../packages/core/src/agents/dot/dotWorkerConfig.js';
import type { AgentConfig } from '../packages/core/src/config/configManagerAgents.js';

const workers = readDotWorkerConfig(JSON.stringify([{
    id: 'dot-test', tokenSha256: 'a'.repeat(64), repositories: ['Acme/Allowed'],
}]));
const repos = [{ name: 'ACME/ALLOWED', enabled: true }];
const agent = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
    id: 'existing', type: 'codex', alias: 'codex', enabled: true,
    dockerImage: 'image', configPath: '~/.codex', supportedModels: [], ...overrides,
});

test('one linked worker exposes a stable stock agent without replacing existing agents', () => {
    const existing = agent();
    const [codex, dot] = projectStockDotAgent([existing], repos, workers);
    assert.equal(codex, existing);
    assert.ok(isStockDotAgent(dot));
    assert.deepEqual(dot.supportedModels, [DOT_MODEL_ID]);
    assert.equal(dot.enabled, true);
    assert.equal(dot.alias, 'dot');
    assert.deepEqual(projectStockDotAgent([existing], repos, workers), [codex, dot]);
    assert.deepEqual(projectStockDotAgent([agent({ alias: 'dot' })], repos, workers).map(a => a.alias), ['dot', 'dot-2']);
});

test('leaves explicit Dot identity and administrator disablement alone', () => {
    const custom = agent({ type: 'dot', alias: 'my-worker', enabled: false });
    const [stock] = projectStockDotAgent([], repos, workers);
    for (const existing of [custom, { ...stock, enabled: false }]) {
        assert.deepEqual(projectStockDotAgent([existing], repos, workers), [existing]);
    }
});

test('does not expose stock Dot outside an enabled repository allowed by valid worker config', () => {
    assert.deepEqual(projectStockDotAgent([], repos, readDotWorkerConfig('[{}]')), []);
    assert.deepEqual(projectStockDotAgent([], [{ name: 'Acme/Allowed', enabled: false }], workers), []);
    assert.deepEqual(projectStockDotAgent([], [{ name: 'Acme/Other', enabled: true }], workers), []);
});

test('does not save a generated entry on unrelated edits, but keeps admin overrides', () => {
    const [dot] = projectStockDotAgent([], repos, workers);
    assert.deepEqual(omitUnmodifiedStockDotAgent([agent(), dot], [dot]), [agent()]);
    for (const override of [{ enabled: false }, { alias: 'my-dot' }, { modelCustomLabels: { [DOT_MODEL_ID]: 'custom-label' } }]) {
        const updated = { ...dot, ...override };
        assert.deepEqual(omitUnmodifiedStockDotAgent([updated], [dot]), [updated]);
    }
});

test('legacy default fallback applies only to a truly empty configuration or a generated sole entry', () => {
    const generated = projectStockDotAgent([], repos, workers);
    assert.ok([].every(isProjectedStockDotAgent));
    assert.ok(generated.every(isProjectedStockDotAgent));
    const [stock] = generated;
    for (const persisted of [
        { ...stock, enabled: false }, { ...stock, alias: 'renamed-dot' }, { ...stock },
    ]) {
        const entries = projectStockDotAgent([persisted], repos, workers);
        assert.equal(entries.length, 1);
        assert.equal(entries.every(isProjectedStockDotAgent), false);
    }
});

test('removing a colliding alias does not persist the previously projected Dot row', () => {
    const previous = projectStockDotAgent([agent({ alias: 'dot' })], repos, workers);
    const stock = { ...previous[1] };
    assert.equal(stock.alias, 'dot-2');
    assert.deepEqual(omitUnmodifiedStockDotAgent([stock], previous), []);
    assert.deepEqual(omitUnmodifiedStockDotAgent([stock], [stock]), [stock]);
    assert.deepEqual(projectStockDotAgent([], [], []), []);
});
