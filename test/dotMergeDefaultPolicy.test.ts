import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import type { Logger } from 'pino';
import * as core from '@propr/core';

let configuredAlias: string | undefined;
let fallback: { config: { alias: string; type: string; enabled: boolean; defaultModel?: string } } | undefined;
const modelLessDot = { config: { alias: 'dot', type: 'dot', enabled: true } };
const registry = {
    ensureInitialized: async () => undefined,
    getAgentByAlias: (alias: string) => alias === 'dot' ? modelLessDot : undefined,
    getDefaultAgent: () => fallback,
};
mock.method(core.AgentRegistry, 'getInstance', () => registry);
await mock.module('@propr/core', {
    namedExports: { ...core, loadSettings: async () => ({ default_agent_alias: configuredAlias }) },
});
const { defaultMergeAgentIsDot } = await import('../src/jobs/mergeConflictAgentRunner.js');
const { resolveDefaultAgentAndModel } = await import('../src/jobs/prCommentAgentUtils.js');
after(core.closeConnection);

const logger = { debug() {} } as Logger;

test('a selected Dot default applies publication policy even if it cannot execute a model', async () => {
    configuredAlias = 'dot';
    fallback = { config: { alias: 'local', type: 'codex', enabled: true, defaultModel: 'fixture-model' } };
    assert.equal(await defaultMergeAgentIsDot(logger), true);
    await assert.rejects(resolveDefaultAgentAndModel(registry as never, logger), core.NoDefaultModelConfiguredError);
});

test('a known local default and an absent default do not acquire Dot publication policy', async () => {
    configuredAlias = undefined;
    assert.equal(await defaultMergeAgentIsDot(logger), false);
    assert.deepEqual(await resolveDefaultAgentAndModel(registry as never, logger), {
        resolvedAlias: 'local', resolvedModel: 'fixture-model',
    });
    fallback = undefined;
    assert.equal(await defaultMergeAgentIsDot(logger), false);
});
