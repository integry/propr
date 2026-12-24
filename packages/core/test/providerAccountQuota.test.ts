import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountGroupProvider, AgentTankUsageWindow } from '@propr/shared';
import { nativeQuotaHeadroom, inspectProviderAccountUsage } from '../src/services/providerAccountQuota.js';
import type { Agent } from '../src/agents/types.js';

const window = (type: string, model: string | null, used_percent: number): AgentTankUsageWindow => ({ type, label: model ?? type, model, used_percent, remaining_percent: 100 - used_percent, resets_at: null, resets_in_seconds: null });
const snapshot = (...windows: AgentTankUsageWindow[]) => ({ directAgentAlias: 'test', accountScope: 'verified-account', tankIdentity: 'tank', capturedAt: new Date(), windows });

test('native quotas accept any applicable window including Grok monthly and Codex weekly only', () => {
  assert.equal(nativeQuotaHeadroom('grok', 'grok-4', snapshot(window('weekly', null, 25), window('monthly', null, 100))), 0);
  assert.equal(nativeQuotaHeadroom('codex', 'gpt-6.2-sol', snapshot(window('weekly', null, 40))), .6);
  assert.equal(nativeQuotaHeadroom('claude', 'claude-sonnet-5-6', snapshot(window('weekly', 'Sonnet', 100), window('weekly', null, 20))), 0);
  assert.equal(nativeQuotaHeadroom('claude', 'claude-opus-5-6', snapshot(window('weekly', 'Sonnet', 100), window('weekly', null, 20))), .8);
});
test('Antigravity buckets remain separate; exact model caps are combined only with its applicable family', () => {
  const reading = snapshot(window('weekly', 'Gemini', 100), window('five_hour', 'Claude and GPT', 30), window('weekly', 'Gemini 4 Neon', 90));
  assert.equal(nativeQuotaHeadroom('antigravity', 'antigravity-gemini-4-neon', reading), 0);
  assert.equal(nativeQuotaHeadroom('antigravity', 'antigravity-claude-opus-5.5', reading), .7);
  assert.equal(nativeQuotaHeadroom('antigravity', 'antigravity-gemini-4-neon', snapshot(window('weekly', 'Gemini 4 Argon', 100))), undefined);
  assert.equal(nativeQuotaHeadroom('antigravity', 'antigravity-gemini-4-neon', snapshot(window('weekly', 'Gemini 4 Neon Weekly Limit Remaining', 50))), .5);
});
test('OpenCode, Vibe and Pi do not borrow unproven quota windows', () => {
  for (const provider of ['opencode', 'vibe', 'pi'] as const) assert.equal(nativeQuotaHeadroom(provider, 'test-model', snapshot(window('weekly', null, 100))), undefined);
});
test('quota admission requires matching independently bound credential proof, and fencing detects changes during read', async () => {
  const agent = { config: { type: 'codex', alias: 'test' } } as Agent;
  const context = { scope: 'execution', accountKey: 'key', mayUseTankQuota: true, tankIdentity: 'tank' };
  const member = { directAgentAlias: 'test', model: 'gpt-6.2-sol' };
  const provider = { getSnapshot: async () => snapshot(window('weekly', null, 100)) };
  assert.deepEqual(await inspectProviderAccountUsage(member, agent, { provider, readContext: async () => context, wait: 'brief' }), { refusal: 'usage cap reached', accountKey: 'key', exhausted: true });
  assert.equal((await inspectProviderAccountUsage(member, agent, { provider, readContext: async () => ({ ...context, tankIdentity: 'other' }), wait: 'brief' }) as {headroom?: number}).headroom, undefined);
  let calls = 0;
  assert.match((await inspectProviderAccountUsage(member, agent, { provider, readContext: async () => ++calls === 1 ? context : { ...context, scope: 'reauth' }, wait: 'brief' }) as {refusal: string}).refusal, /changed/);
  calls = 0;
  assert.deepEqual(await inspectProviderAccountUsage(member, agent, { provider, readContext: async () => ++calls === 1 ? context : { ...context, tankIdentity: 'renewed-proof' }, wait: 'brief' }), { headroom: undefined, accountScope: 'execution', accountKey: 'key' });
  for (const state of ['error', 'stale', 'disabled', 'unknown', 'wrong_account'] as const) {
    const result = await inspectProviderAccountUsage(member, agent, { provider: { ...provider, getReading: async () => ({ state, snapshot: await provider.getSnapshot() }) }, readContext: async () => context, wait: 'brief' });
    assert.deepEqual(result, { headroom: undefined, accountScope: 'execution', accountKey: 'key' });
  }
  for (const type of ['opencode', 'vibe', 'pi'] satisfies AccountGroupProvider[]) {
    assert.deepEqual(await inspectProviderAccountUsage(member, { config: { type, alias: 'test' } } as Agent, { provider: { getSnapshot: async () => { throw new Error('unexpected probe'); } }, readContext: async () => ({ ...context, mayUseTankQuota: false }), wait: 'brief' }), { headroom: undefined, accountScope: 'execution', accountKey: 'key' });
  }
});
