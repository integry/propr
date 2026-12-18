import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOT_MODEL_ID, findSyntheticReferencesToDirectAgent, type SyntheticAgentConfig } from '@propr/shared';
import { hasDotWorkerRepository, isProjectedStockDotAgent, isStockDotAgent, omitUnmodifiedStockDotAgent, planStockDotAgentSave, projectStockDotAgent } from '../packages/core/src/config/stockDotAgent.js';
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
    for (const override of [{ enabled: false }, { alias: 'my-dot' }, { modelCustomLabels: { [DOT_MODEL_ID]: 'custom-label' } },
    { dotSubagentDefaults: { reasoningEffort: 'xhigh' as const } }]) {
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

test('pins an explicitly selected default or pool member only if its projected alias would drift', () => {
    const previous = projectStockDotAgent([agent({ alias: 'dot' })], repos, workers);
    const stock = { ...previous[1] };
    const pool = [{ alias: 'my-pool', models: [{ id: 'my-pool-model', members: [{ directAgentAlias: stock.alias }] }] }] as SyntheticAgentConfig[];
    const references = [
        (alias: string) => alias === stock.alias,
        (alias: string) => findSyntheticReferencesToDirectAgent(pool, alias).length > 0,
    ];
    for (const isReferenced of references) {
        assert.deepEqual(omitUnmodifiedStockDotAgent([stock], previous, isReferenced), [stock]);
        assert.deepEqual(omitUnmodifiedStockDotAgent(previous, previous, isReferenced), [previous[0]]);
    }
    assert.equal(hasDotWorkerRepository(repos, workers), true);
    assert.equal(hasDotWorkerRepository(repos, []), false);
    assert.equal(hasDotWorkerRepository([{ name: 'Acme/Other', enabled: true }], workers), false);
});


test('preferences never turn saved identity into trusted stock or create repository eligibility', () => {
    const defaults = { model: 'fixture-v1', reasoningEffort: 'medium' as const };
    const previous = projectStockDotAgent([], repos, workers);
    const stock = { ...previous[0], dotSubagentDefaults: defaults };
    assert.deepEqual(planStockDotAgentSave([stock], previous), { agents: [], stockDefaults: defaults });
    const projectedAfterSave = projectStockDotAgent([], repos, workers, { storedDefaults: defaults });
    assert.ok(projectedAfterSave.every(isProjectedStockDotAgent));
    assert.deepEqual(projectedAfterSave[0].dotSubagentDefaults, defaults);
    assert.deepEqual(projectStockDotAgent([], [], workers, { storedDefaults: defaults }), []);
    assert.deepEqual(projectStockDotAgent([], repos, [], { storedDefaults: defaults }), []);
    assert.ok(!('dotSubagentDefaults' in projectStockDotAgent([], repos, workers, { storedDefaults: { model: 'sk-invalid' } })[0]));
    assert.deepEqual(planStockDotAgentSave([stock], [stock]), { agents: [stock] });
    const disabled = { ...stock, enabled: false };
    assert.deepEqual(planStockDotAgentSave([disabled], previous), { agents: [disabled], stockDefaults: null });
    const collided = projectStockDotAgent([agent({ alias: 'dot' })], repos, workers);
    const stillReferenced = { ...collided[1], dotSubagentDefaults: defaults };
    assert.deepEqual(planStockDotAgentSave([stillReferenced], collided, alias => alias === 'dot-2'),
        { agents: [stillReferenced], stockDefaults: null });
});

test('verified OAuth registration can expose stock Dot only for enabled monitored repos without replacing a local choice', () => {
    const local = agent({ alias: 'my-local-agent' });
    const withOAuth = { oauthRegistered: true };
    const [existing, dot] = projectStockDotAgent([local], [{ name: 'Acme/Monitored', enabled: true }], [], withOAuth);
    assert.equal(existing, local);
    assert.equal(dot.type, 'dot');
    assert.deepEqual(projectStockDotAgent([local], [{ name: 'Acme/Disabled', enabled: false }], [], withOAuth), [local]);
});
