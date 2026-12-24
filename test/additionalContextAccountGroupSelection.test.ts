import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { RelevanceOptions } from '../packages/core/src/services/relevanceService.js';

const root = '../packages/core/src';
const config = { enabled: true, supportedModels: ['default-model', 'exact:v2'], defaultModel: 'default-model' };
const agent = { config };
const getAgentByAlias = mock.fn((_alias: string): typeof agent | undefined => agent);
const getDefaultAgent = mock.fn(() => ({ config: { alias: 'unrelated' } }));
const session = { fork: mock.fn() };
const beginRoutingSession = mock.fn((_opts: unknown) => session);
await mock.module(`${root}/agents/AgentRegistry.js`, { namedExports: { getAgentRegistry: () => ({
  ensureInitialized: async () => {}, getAgentByAlias, getDefaultAgent, beginRoutingSession
}) } });
await mock.module(`${root}/auth/githubAuth.js`, { namedExports: { getGitHubInstallationToken: async () => 'fixture' } });
await mock.module(`${root}/git/repoManager.js`, { namedExports: { ensureRepoCloned: async () => '/test/checkout' } });
const findRelevantFiles = mock.fn(async (_dir: string, _prompt: string, _options: RelevanceOptions) => ({ files: [] }));
await mock.module(`${root}/services/relevanceService.js`, { namedExports: { findRelevantFiles } });
await mock.module(`${root}/services/context/generateContext.js`, { namedExports: { generateContext: async () => ({
  context: 'reference text', totalTokens: 2, totalFiles: 1, includedFiles: ['readme.md']
}) } });
const { generateAdditionalContext } = await import('../packages/core/src/services/context/additionalContext.js');

async function rank(contextModel?: string, fastRelevance = false) {
  findRelevantFiles.mock.resetCalls();
  getDefaultAgent.mock.resetCalls();
  beginRoutingSession.mock.resetCalls();
  const result = await generateAdditionalContext({ repositories: [{ repository: 'owner/reference', branch: 'docs' }],
    prompt: 'reference', contextModel, fastRelevance, authToken: 'fixture', tokenBudget: 50 });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.repositoriesIncluded, ['owner/reference']);
  assert.equal(findRelevantFiles.mock.callCount(), 1);
  const options = findRelevantFiles.mock.calls[0].arguments[2];
  assert.equal(options.repoName, 'owner/reference');
  assert.equal(options.branch, 'docs');
  return options;
}

test('reference context keeps local ranking but never sends stale group work to a default account', async () => {
  for (const available of [undefined, { config: { ...config, enabled: false } }, { config: { ...config, supportedModels: ['other'] } }]) {
    getAgentByAlias.mock.mockImplementation(() => available);
    const options = await rank('accounts-codex:exact:v2');
    assert.equal(options.agent, undefined);
    assert.equal(options.routingSession, undefined);
    assert.equal(options.useLLMKeywords, false);
    assert.equal(options.useSummaryScoring, false);
    assert.equal(getDefaultAgent.mock.callCount(), 0);
    assert.equal(beginRoutingSession.mock.callCount(), 0);
  }
});

test('reference context binds the selected group model to both ranking stages; unset, legacy, and fast paths retain their defaults', async () => {
  getAgentByAlias.mock.mockImplementation(alias => alias === 'accounts-codex' ? agent : undefined);
  const routed = await rank('accounts-codex:exact:v2');
  assert.equal(routed.agent, agent);
  assert.equal(routed.modelId, 'exact:v2');
  assert.equal(routed.routingSession, session);
  assert.equal(routed.useLLMKeywords, true);
  assert.equal(routed.useSummaryScoring, true);
  assert.deepEqual(beginRoutingSession.mock.calls[0].arguments, [{ requestedAgentAlias: 'accounts-codex', requestedModel: 'exact:v2' }]);
  assert.equal(getDefaultAgent.mock.callCount(), 0);
  for (const selection of [undefined, 'legacy-pool:old']) {
    const ordinary = await rank(selection);
    assert.equal(getDefaultAgent.mock.callCount(), 1);
    assert.equal(ordinary.agent?.config.alias, 'unrelated');
    assert.equal(ordinary.routingSession, undefined);
  }
  const local = await rank('accounts-codex:exact:v2', true);
  assert.equal(local.agent, undefined);
  assert.equal(local.useLLMKeywords, false);
  assert.equal(beginRoutingSession.mock.callCount(), 0);
});
