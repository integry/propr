import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

let stored: unknown = [];
let failRead = false;
const saved: Array<[string, unknown]> = [];
await mock.module('../packages/core/src/config/configStore.js', {
    namedExports: {
        getConfigStrict: async (key: string) => {
            assert.equal(key, 'agent_runners');
            if (failRead) throw new Error('database unavailable');
            return stored;
        },
        saveConfig: async (key: string, value: unknown) => { saved.push([key, value]); return true; },
    },
});

const { loadAgentRunnerDefinitions, saveAgentRunnerDefinitions } = await import('../packages/core/src/agents/runtime/agentRunnerStore.ts');
const { operatorAgentRunners, agentRunnerKind } = await import('../packages/core/src/agents/runtime/runtimeSelection.ts');

test('operator-defined runners are stored with the instance settings and loaded into the process', async () => {
    await saveAgentRunnerDefinitions([{ id: 'team-a', kind: 'sprites', settings: { PROPR_SPRITES_TOKEN: 't' }, limit: 2 }]);
    assert.deepEqual(saved, [['agent_runners', [{ id: 'team-a', kind: 'sprites', settings: { PROPR_SPRITES_TOKEN: 't' }, enabled: true, limit: 2 }]]]);
    await assert.rejects(saveAgentRunnerDefinitions([{ id: 'sprites', kind: 'sprites' }]), /built-in runner id/);
    assert.equal(saved.length, 1);

    stored = saved[0][1];
    await loadAgentRunnerDefinitions();
    assert.deepEqual(operatorAgentRunners().map(runner => runner.id), ['team-a']);
    assert.equal(agentRunnerKind('team-a'), 'sprites');
    assert.equal(agentRunnerKind('docker'), 'docker');

    // A settings update without the runner removes it; a failed read keeps the loaded definitions.
    stored = [{ id: 'team-b', kind: 'docker' }];
    await loadAgentRunnerDefinitions();
    assert.deepEqual(operatorAgentRunners().map(runner => runner.id), ['team-b']);
    failRead = true;
    assert.equal(await loadAgentRunnerDefinitions(), undefined);
    assert.deepEqual(operatorAgentRunners().map(runner => runner.id), ['team-b']);
});
