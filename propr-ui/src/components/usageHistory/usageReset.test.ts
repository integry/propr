import { describe, expect, it } from 'vitest';
import { usageReset } from './usageReset';
import { getAllMetrics, type UsageMetric } from '../agentTankMetrics';
import { normalizeUsageWindows } from '../../../../packages/core/src/services/agentTankAccountUsage';

const now = Date.parse('2026-12-20T20:00:00Z');
const hour = 3600_000;
const iso = (hours: number) => new Date(now + hours * hour).toISOString();
const metric: UsageMetric = { label: 'Weekly', cycle: 'weekly', percent: 9 };
describe('usage reset presentation', () => {
  it.each([['session', 5], ['five_hour', 5], ['daily', 24], ['weekly', 168]] as const)(
    'marks time elapsed rather than percent used in a %s window', (cycle, hours) => {
      expect(usageReset({ ...metric, cycle, resetsAt: iso(hours / 4) }, undefined, now)).toMatchObject({
        elapsedPercent: 75, periodStart: now - 0.75 * hours * hour,
      });
    });
  it('uses the original observation for numeric and compact legacy countdowns, not render time', () => {
    const expected = { remaining: 'in 1h 4m', deadline: now + hour + 240_000 };
    for (const data of [{ resetsInSeconds: 7440 }, { resetsIn: '2h4m' }]) {
      expect(usageReset({ ...metric, ...data }, iso(-1), now)).toMatchObject(expected);
      expect(usageReset({ ...metric, ...data }, iso(-1), now + hour)).toMatchObject({ ...expected, remaining: 'in 4m' });
    }
  });
  it('prefers a valid absolute deadline over a conflicting offset and handles sub-minute resets', () => {
    expect(usageReset({ ...metric, resetsAt: iso(0.01), resetsInSeconds: 3600 }, iso(0), now).remaining).toBe('in <1m');
  });
  it.each([undefined, 'monthly', 'unknown', 'custom'])('does not fabricate %s window duration', cycle => {
    const { elapsedPercent, remaining } = usageReset({ ...metric, cycle, resetsAt: iso(24) }, undefined, now);
    expect(elapsedPercent).toBeUndefined();
    expect(remaining).toBe('in 1d');
  });
  it('does not invent a session for a legacy model with no cycle', () => {
    const [model] = getAllMetrics({ name: 'antigravity', usage: { models: [{ model: 'Demo', percentUsed: 20, resetsIn: '3h' }] } });
    expect(usageReset(model, iso(0), now).elapsedPercent).toBeUndefined();
  });
  function projectNormalized(status: Parameters<typeof normalizeUsageWindows>[0], observedAt = iso(-1)) {
    const windows = normalizeUsageWindows(status, 'antigravity', new Date(observedAt));
    const [projected] = getAllMetrics({ name: status.name, accountProvider: 'antigravity', accountState: 'fresh',
      windows, usage: {} });
    return { window: windows[0], metric: projected, reset: usageReset(projected, observedAt, now) };
  }

  it('preserves an unclassified legacy model as a visible quota with a deadline, not a fictional five-hour cycle', () => {
    const { window, metric: projected, reset } = projectNormalized({ name: 'model', usage: {
      models: [{ model: 'Demo', percentUsed: 20, resetsInSeconds: 10800 }],
    } });
    expect(window).toMatchObject({ metricKey: 'model:Demo', type: 'session', modelSessionCycleReported: false, used_percent: 20 });
    expect(projected.historyKey).toBe('model:Demo');
    expect(reset).toEqual({ deadline: now + hour * 2, remaining: 'in 2h' });
    // Before provenance was recorded, the same saved row could not prove a five-hour cycle either.
    const old = { ...window };
    delete old.modelSessionCycleReported;
    const [oldMetric] = getAllMetrics({ name: 'model', accountProvider: 'antigravity', windows: [old], usage: {} });
    expect(usageReset(oldMetric, iso(-1), now)).toEqual(reset);
  });

  it('carries a text-only daily reset through the canonical account response without modifying scheduling inputs', () => {
    const { window, reset } = projectNormalized({ name: 'model', usage: {
      models: [{ model: 'Demo', cycle: 'daily', percentUsed: 20, resetsIn: '3h' }],
    } });
    expect(window).toMatchObject({ resets_at: null, resets_in_seconds: null, displayResetInSeconds: 10800 });
    expect(reset).toMatchObject({ remaining: 'in 2h', deadline: now + 2 * hour, periodStart: now - 22 * hour });
    expect(reset.elapsedPercent).toBeCloseTo(100 * 22 / 24);
  });

  it('prefers authoritative absolute reset and respects an actual canonical five-hour model cycle', () => {
    const absolute = iso(2);
    const { window, reset } = projectNormalized({
      name: 'model', usage: { models: [{ model: 'Demo', percentUsed: 20, resetsIn: '4h' }] },
      windows: [{ label: 'Demo', model: 'Demo', type: 'session', used_percent: 24,
        remaining_percent: 76, resets_at: absolute, resets_in_seconds: 900 }],
    });
    expect(window).toMatchObject({ metricKey: 'model:Demo', modelSessionCycleReported: true, resets_at: absolute,
      resets_in_seconds: 900, displayResetInSeconds: 14400, used_percent: 24 });
    expect(reset).toMatchObject({ remaining: 'in 2h', elapsedPercent: 60, periodStart: now - 3 * hour });
  });

  it('does not advertise a new window for an expired, stale or implausibly distant reset', () => {
    for (const m of [{ ...metric, resetsAt: iso(0) }, { ...metric, resetsAt: iso(-1) }, { ...metric, stale: true, resetsAt: iso(1) }]) {
      expect(usageReset(m, undefined, now)).toEqual({ deadline: Date.parse(m.resetsAt), remaining: 'Awaiting fresh reading' });
    }
    expect(usageReset({ ...metric, resetsAt: iso(200) }, undefined, now).elapsedPercent).toBeUndefined();
  });
  it('retains the reported duration without inventing a deadline when the observation is missing or in the future', () => {
    for (const captured of [undefined, iso(1)]) {
      expect(usageReset({ ...metric, resetsIn: '2h' }, captured, now)).toEqual({ remaining: '2h at last reading · exact time unavailable' });
    }
  });
  it('does not derive an absolute time from malformed text, missing/future observation, or invalid offsets', () => {
    for (const [extra, captured] of [[{ resetsIn: '-2h' }, iso(0)], [{ resetsIn: 'was 2h' }, iso(0)],
      [{ resetsInSeconds: -1 }, iso(0)],
      [{ resetsInSeconds: 1e15 }, iso(0)], [{ resetsAt: 'invalid' }, iso(0)]] as const) {
      expect(usageReset({ ...metric, ...extra }, captured, now)).toEqual({ remaining: 'Not reported' });
    }
  });
});
