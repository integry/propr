import { describe, expect, it } from 'vitest';
import {
  describeRate, describeWaitReasons, formatAge, formatLoad, formatMachineCost, formatPlatform, formatRunnerRate, parseWholeNumber,
  rateDraftOf, rateFromDraft,
} from './runnerFormat';

describe('runner formatting', () => {
  it('formats machine age and cost', () => {
    expect(formatAge(42)).toBe('42s');
    expect(formatAge(12 * 60 + 5)).toBe('12m');
    expect(formatAge(2 * 3600 + 5 * 60)).toBe('2h 5m');
    expect(formatAge(3 * 86400 + 4 * 3600)).toBe('3d 4h');
    expect(formatMachineCost(0.42)).toBe('$0.42');
    expect(formatMachineCost(null)).toBe('—');
  });

  it('names the rate and where it comes from', () => {
    expect(formatRunnerRate({ hourlyUsd: 0.4, rateSource: 'operator', rate: { perHourUsd: 0.4 } })).toBe('$0.40/h · runner rate');
    expect(formatRunnerRate({ hourlyUsd: 0.05, rateSource: 'rate_table', rate: null })).toBe('$0.050/h · rate table');
    expect(formatRunnerRate({ hourlyUsd: null, rateSource: 'provider', rate: null })).toBe('measured usage · provider price');
    expect(formatRunnerRate({ hourlyUsd: null, rateSource: 'none', rate: null })).toBe('No rate');
    expect(describeRate({ monthlyUsd: 120, billedWhileIdle: true })).toBe('$120/month, billed while idle');
  });

  it('describes wait reasons, load and platform', () => {
    expect(describeWaitReasons({ globalLimit: 2, agentCeiling: 0, runnerLimit: 1, recovering: 0, starting: 0 })).toBe('2 global limit, 1 runner limit');
    expect(describeWaitReasons({ globalLimit: 0, agentCeiling: 0, runnerLimit: 0, recovering: 0, starting: 0 })).toBe('No waiting launches');
    expect(formatLoad({ cpuCores: 1.5, cpuTotal: 8, memoryBytes: 2 * 1024 ** 3, memoryTotalBytes: 16 * 1024 ** 3, sampledAt: '' })).toBe('1.5 / 8 cores · 2.0 GiB / 16.0 GiB');
    expect(formatLoad(null)).toBeNull();
    expect(formatPlatform({ os: 'darwin', arch: 'arm64' })).toBe('darwin/arm64');
    expect(formatPlatform({ os: null, arch: null })).toBeNull();
  });

  it('turns rate drafts into a rate, a clear, or an error', () => {
    expect(rateFromDraft({ ...rateDraftOf(null), perHourUsd: '0.25', billedWhileIdle: true })).toEqual({ rate: { perHourUsd: 0.25, billedWhileIdle: true } });
    expect(rateFromDraft(rateDraftOf(null))).toEqual({ rate: null });
    expect(rateFromDraft({ ...rateDraftOf(null), monthlyUsd: '-1' })).toEqual({ error: 'Monthly (USD) must be a non-negative number' });
    expect(rateDraftOf({ perCpuSecondUsd: 0.00001 }).perCpuSecondUsd).toBe('0.00001');
  });

  it('parses whole numbers for limits and scaling fields', () => {
    expect(parseWholeNumber('3', 'Limit', 1)).toEqual({ value: 3 });
    expect(parseWholeNumber('', 'Min warm', 0, true)).toEqual({});
    expect(parseWholeNumber('', 'Max machines', 1)).toEqual({ error: 'Max machines is required' });
    expect(parseWholeNumber('1.5', 'Limit', 1).error).toMatch(/whole number/);
    expect(parseWholeNumber('0', 'Limit', 1).error).toMatch(/at least 1/);
  });
});
