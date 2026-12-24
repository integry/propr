import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAgent } from '../packages/core/src/agents/impl/ClaudeAgent.js';
import { verifiedClaudeExecutionVersion } from '../packages/core/src/agents/claudeExecutionVersion.js';
import { verifiedLocalCliVersion } from '../packages/core/src/agents/localCatalogImage.js';
import type { AgentConfig, AgentTaskOptions } from '../packages/core/src/agents/types.js';
import { closeConnection } from '../packages/core/src/db/connection.js';

after(closeConnection);

const model = 'claude-opus-5-6';
function config(runtime: AgentConfig['runtime'], pin: string, image: string): AgentConfig {
    return {
        alias: 'claude-test', id: 'test', type: 'claude', enabled: true, configPath: '/unused',
        supportedModels: [model], defaultModel: model, runtime, cliVersionType: 'specific',
        cliVersion: pin, cliVersionResolved: pin, dockerImage: 'propr/agent:test-56@sha256:' + createHash('sha256').update(image).digest('hex'),
    };
}

test('existing 5.6 selections cannot launch tasks, goals or analyses below the declared minimum', async () => {
    const saved = config('remote-test', '2.1.352', 'old');
    const agent = new ClaudeAgent(saved);
    const refusal = /require Claude Code 2\.1\.354 or newer.*2\.1\.352/;
    await assert.rejects(agent.analyze('no work', { model: 'claude-sonnet-5-6' }), refusal);
    for (const executionMode of ['task', 'goal']) {
        await assert.rejects(agent.executeTask({ executionMode } as AgentTaskOptions), refusal);
    }
    assert.equal(saved.defaultModel, model);
    assert.equal(await agent.verifiedCliVersionForModel('claude-opus-5-5'), undefined);
});

test('budget evidence comes from the local execution image, never the configured pin on an unknown route', async () => {
    for (const version of ['2.1.352', '2.1.357']) {
        const saved = config('docker', '2.1.357', version);
        // Prime the real lookup cache with a synthetic local image inspector. No container or credentials.
        await verifiedLocalCliVersion(saved, async () => version);
        const agent = new ClaudeAgent(saved);
        if (version === '2.1.352') await assert.rejects(agent.verifiedCliVersionForModel(model), /2\.1\.352/);
        else assert.equal(await agent.verifiedCliVersionForModel(model), version);
        for (const runtime of ['remote-test', ['docker', 'remote-test']]) {
            assert.equal(await new ClaudeAgent({ ...saved, runtime }).verifiedCliVersionForModel(model), undefined);
        }
    }
});

test('a mutable tag never grants 1M and a retag to an old CLI fails preflight despite a cached display sample', async () => {
    const saved = { ...config('docker', '2.1.357', 'retag'), dockerImage: 'propr/agent:latest' };
    let label = '2.1.357', reads = 0;
    const inspect = async () => { reads++; return label; };
    await verifiedLocalCliVersion(saved, inspect);
    assert.equal(await verifiedClaudeExecutionVersion(saved, model, inspect), undefined);
    label = '2.1.352';
    await assert.rejects(verifiedClaudeExecutionVersion(saved, model, inspect), /2\.1\.352/);
    assert.equal(reads, 3);
});
