import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsageWindows, accountUsageWindows } from '../packages/core/src/services/agentTankAccountUsage.js';

const captured = new Date('2026-10-17T12:00:00Z');
test('merges mixed transports without losing model-only rows or moving absolute resets on a later read', () => {
  const usage = { fiveHour: { percentLeft: 81, resetsInSeconds: 30 }, weekly: { percentUsed: 0 },
    modelLimits: [{ name: 'GPT Pro', weekly: { percentLeft: 60, resetsInSeconds: 900 } }] };
  const windows = [{ type: 'weekly', label: 'Premium models', model: 'GPT Pro', used_percent: null,
    remaining_percent: 62, resets_in_seconds: 600, resets_at: null }];
  const normalized = normalizeUsageWindows({ name: 'night shift', usage, windows }, 'codex', captured);
  assert.deepEqual(normalized.map(w => [w.metricKey, w.model, w.used_percent, w.resets_at]), [
    ['GPT Pro:weekly', 'GPT Pro', 38, '2026-10-17T12:10:00.000Z'],
    ['fiveHour', null, 19, '2026-10-17T12:00:30.000Z'], ['weekly', null, 0, null],
  ]);
  assert.deepEqual(normalizeUsageWindows({ name: 'night shift', usage: {}, windows: normalized }, 'codex',
    new Date('2026-10-17T12:09:00Z')), normalized);
  assert.equal(accountUsageWindows({ name: 'night shift', usage: {}, windows: [normalized[0]] }, captured).weekly, undefined);
});

test('legacy model pools retain identities, percentages and resets without becoming account caps', () => {
  const usage = { models: [{ model: 'GPT pool – weekly', group: 'GPT pool', cycle: 'weekly', usageLeft: 3,
    resetsAt: '2026-10-20T09:00:00Z' }, { model: 'broken', percentUsed: -10 }] };
  const rows = normalizeUsageWindows({ name: 'arbitrary', usage }, 'antigravity', captured);
  assert.deepEqual(rows.map(w => [w.metricKey, w.model, w.type, w.used_percent, w.resets_at]), [
    ['model:GPT pool – weekly', 'GPT pool', 'weekly', 97, '2026-10-20T09:00:00.000Z'],
  ]);
  assert.equal(accountUsageWindows({ name: 'arbitrary', usage }, captured).weekly, undefined);
});

test('two canonical model pools with the same window label do not fork or overwrite each other’s metric series', () => {
  const base = { type: 'weekly', label: 'Weekly', model: 'Gemini', used_percent: 67, remaining_percent: null,
    resets_in_seconds: null, resets_at: null };
  const status = { name: 'night', usage: {}, windows: [base, { ...base, model: 'Claude' }] };
  const rows = normalizeUsageWindows(status, 'agy', captured);
  assert.equal(new Set(rows.map(row => row.metricKey)).size, 2);
});

test('canonical group and legacy cycle-suffixed Antigravity name describe one measurement, not two quotas', () => {
  const status = { name: 'night', usage: { models: [{ model: 'Gemini 4 Argon Weekly Limit', usageLeft: 70 }] },
    windows: [{ type: 'weekly', label: 'Gemini 4 Argon', model: 'Gemini 4 Argon', used_percent: 36,
      remaining_percent: 64, resets_at: null, resets_in_seconds: 45 }] };
  const rows = normalizeUsageWindows(status, 'agy', captured);
  assert.deepEqual(rows.map(row => [row.type, row.used_percent, row.metricKey]),
    [['weekly', 36, 'model:Gemini 4 Argon Weekly Limit']]);
});
