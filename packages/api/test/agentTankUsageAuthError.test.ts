/**
 * A Claude login the provider rejected keeps its Usage line, marked
 * "Login expired", instead of the block quietly dropping Claude.
 */

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const CLAUDE_UNUSABLE = 'Claude Code credentials could not be refreshed, so its usage was not measured this time.';

let snapshot: Record<string, unknown> | undefined;
let view: { agents: Record<string, unknown>; measuredAt: Record<string, string>; stale: string[]; detail?: string };

await mock.module('@propr/core', {
  namedExports: {
    loadAgentTankSettings: async () => ({ mode: 'bundled', enabled: true, url: 'http://0.0.0.0:3456' }),
    getAgentTankStatuses: async () => snapshot,
    getBundledUsageView: async () => view,
    getBundledAgentTankProbeIssue: () => view.detail,
    observeAgentTankUsageSnapshot: async () => {},
    changedUsageResults: async () => new Set(),
  },
});

const { readAgentTankUsageResponse } = await import('../services/agentTankUsageResponse.js');

const codex = { name: 'codex', usage: { session: { percentUsed: 7 } } };
const claude = { name: 'claude', usage: { session: { percentUsed: 25 } } };

test('a failed Claude probe with an expired login keeps the Claude row with an auth error', async () => {
  snapshot = { codex };
  view = { agents: { codex }, measuredAt: { codex: '2026-12-09T09:00:00.000Z' }, stale: [], detail: CLAUDE_UNUSABLE };

  const response = await readAgentTankUsageResponse({ claudeLoginsExpired: async () => true });
  assert.deepEqual(Object.keys(response.agents ?? {}).sort(), ['claude', 'codex']);
  assert.equal((response.agents?.claude as { authError?: string }).authError, 'expired');
  assert.match(response.agents?.claude.error ?? '', /Claude login has expired/);
  assert.equal(response.agents?.codex, codex);
});

test('the Claude row replaces a stale measurement taken before the login was rejected', async () => {
  snapshot = { codex };
  view = {
    agents: { codex, claude },
    measuredAt: { codex: '2026-12-09T09:00:00.000Z', claude: '2026-12-09T07:00:00.000Z' },
    stale: ['claude'],
    detail: CLAUDE_UNUSABLE,
  };
  const response = await readAgentTankUsageResponse({ claudeLoginsExpired: async () => true });
  assert.equal((response.agents?.claude as { authError?: string }).authError, 'expired');
  assert.equal(response.stale, undefined);
  assert.equal(response.measuredAt?.claude, undefined);
});

test('only Claude failing still shows the block with the Claude row', async () => {
  snapshot = {};
  view = { agents: {}, measuredAt: {}, stale: [], detail: CLAUDE_UNUSABLE };
  const response = await readAgentTankUsageResponse({ claudeLoginsExpired: async () => true });
  assert.equal(response.error, undefined);
  assert.deepEqual(Object.keys(response.agents ?? {}), ['claude']);
});

test('a current Claude measurement, or a login not known to be expired, is left alone', async () => {
  snapshot = { codex, claude };
  view = { agents: { codex, claude }, measuredAt: {}, stale: [] };
  let asked = false;
  const current = await readAgentTankUsageResponse({ claudeLoginsExpired: async () => { asked = true; return true; } });
  assert.equal(current.agents?.claude, claude);
  assert.equal(asked, false, 'a measured Claude row needs no login check');

  snapshot = { codex };
  view = { agents: { codex }, measuredAt: {}, stale: [], detail: CLAUDE_UNUSABLE };
  const unknown = await readAgentTankUsageResponse({ claudeLoginsExpired: async () => false });
  assert.deepEqual(Object.keys(unknown.agents ?? {}), ['codex']);
});

test('a Claude row measured now with an OAuth-expired error is kept with the expired state', async () => {
  const refused = { name: 'claude', usage: {}, error: 'Failed to authenticate: OAuth session expired and could not be refreshed' };
  snapshot = { codex, claude: refused };
  view = { agents: { codex, claude: refused }, measuredAt: { codex: '2026-12-09T09:00:00.000Z', claude: '2026-12-09T09:00:00.000Z' }, stale: [] };
  const response = await readAgentTankUsageResponse({ claudeLoginsExpired: async () => true });
  assert.equal((response.agents?.claude as { authError?: string }).authError, 'expired');
  assert.match(response.agents?.claude.error ?? '', /Claude login has expired/);
  assert.equal(response.agents?.codex, codex);
});

test('account-scoped rows bypass the legacy provider cache and resolve expired credentials by exact alias', async () => {
  const quota = { type: 'weekly', label: 'Weekly', model: null, used_percent: 20, remaining_percent: 80,
    resets_at: null, resets_in_seconds: null };
  const captured = '2026-12-09T08:00:00Z';
  const base = { accountProvider: 'claude', usage: {}, windows: [quota], lastUpdated: captured };
  snapshot = {
    team: { ...base, name: 'team', accountState: 'stale' },
    spare: { ...base, name: 'spare', accountState: 'stale' },
    personal: { ...base, name: 'personal', accountState: 'fresh' },
    missing: { accountProvider: 'codex', name: 'missing', usage: {}, accountState: 'unknown' },
  };
  view = { agents: { claude }, measuredAt: {}, stale: [] };
  const checked: string[] = [];
  const response = await readAgentTankUsageResponse({ claudeLoginsExpired: async alias => {
    checked.push(String(alias)); return alias === 'spare';
  } });
  assert.deepEqual(checked, ['team', 'spare']);
  assert.deepEqual(Object.keys(response.agents ?? {}), ['team', 'spare', 'personal', 'missing']);
  assert.deepEqual(response.stale, ['team']);
  assert.deepEqual({ ...response.measuredAt }, { team: captured, personal: captured });
  assert.equal((response.agents?.spare as { authError?: string }).authError, 'expired');
  assert.equal(response.agents?.missing.accountState, 'unknown');
});

test('a failed account probe marks only retained windows stale and never restores an expired login', async () => {
  const captured = '2026-12-09T08:00:00Z';
  const failed = { accountProvider: 'claude', accountState: 'error', usage: {}, error: 'Probe failed.' };
  const retained = { ...failed, lastUpdated: captured, windows: [{ type: 'session', label: 'Session', model: null,
    used_percent: 42, remaining_percent: 58, resets_at: null, resets_in_seconds: null }] };
  snapshot = {
    team: { ...retained, name: 'team' },
    expired: { ...retained, name: 'expired' },
    missing: { ...failed, name: 'missing', windows: [] },
  };
  const response = await readAgentTankUsageResponse({ claudeLoginsExpired: async alias => alias === 'expired' });
  assert.deepEqual(response.stale, ['team']);
  assert.deepEqual({ ...response.measuredAt }, { team: captured });
  assert.equal(response.agents?.team.accountState, 'error');
  assert.equal(response.agents?.team.windows?.[0].used_percent, 42);
  assert.equal(response.agents?.team.error, 'Probe failed.');
  assert.equal((response.agents?.expired as { authError?: string }).authError, 'expired');
  assert.equal(response.agents?.expired.windows, undefined);
});
