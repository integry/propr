import { describe, expect, it } from 'vitest';
import { runnerRunDetails } from './runnerRunDetails';
import type { HistoryItem } from './types';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 20, 1, 0, seconds)).toISOString();
const entry = (seconds: number, metadata: HistoryItem['metadata']): HistoryItem => ({ state: 'CLAUDE_EXECUTION', timestamp: at(seconds), metadata });
const step = (seconds: number, status: string, run?: string, runner = 'pm-machine', phase = 'connect') => entry(seconds, {
  event: 'agent.runner.startup', remoteRunner: { status, step: phase, runner, run },
});
const digest = `sha256:${'a'.repeat(64)}`;

describe('selected runner details', () => {
  it('shows only a matched slot receipt on the original attempt, not a released slot or provider deletion', () => {
    const slot = (run: string, reapedAt?: string) => entry(1, { event: 'agent.runner.startup',
      remoteRunner: { step: 'slot', status: 'completed', run, runner: 'remote', reapedAt } });
    const { attempts } = runnerRunDetails([slot('old', at(15)), entry(3, { event: 'agent.runner.teardown',
      remoteRunner: { run: 'old', runner: 'remote', outcome: 'unconfirmed' } }), slot('new'), slot('bad', 'not-a-date')])!;
    expect(attempts.map(a => a.teardown)).toEqual([[{ label: 'Removal not confirmed', at: at(3) },
      { label: 'Runner reported lease cleanup', at: at(15) }], undefined, undefined]);
  });

  it('shows a bound provider receipt on its named machine attempt without treating it as slot cleanup', () => {
    const machine = (run: string | undefined, removedAt?: string, status = 'completed', phase = 'machine') => entry(1, {
      event: 'agent.runner.startup', remoteRunner: { step: phase, status, run, runner: 'cloud', providerMachineRemovedAt: removedAt },
    });
    const { attempts } = runnerRunDetails([
      machine('old', at(15)), machine('retry'), machine('invalid-timestamp', 'not-a-date'),
      machine('failed-start', at(20), 'failed'), machine('remote-slot', at(20), 'completed', 'slot'), machine(undefined, at(20)),
    ])!;
    expect(attempts.map(({ name, teardown }) => [name, teardown])).toEqual([
      ['old', [{ label: 'Provider confirmed the ephemeral machine is gone', at: at(15) }]],
      ['retry', undefined], ['invalid-timestamp', undefined], ['failed-start', undefined], ['remote-slot', undefined], [undefined, undefined],
    ]);
  });

  it('prefers the configured placement and shows recorded, finite usage and immutable identifiers only', () => {
    const detail = runnerRunDetails([
      entry(0, { event: 'agent.runtime', agentRuntime: { agentAlias: 'codex', agentType: 'codex', cliVersion: '1.2.3', image: `https://private.example/path@${digest}` } }),
      entry(1, { event: 'agent.runner', agentRunner: { runner: 'gpu', run: 'codex-fix-long', spilled: { from: 'local', afterMs: 1250 }, skipped: [{ runner: 'off', reason: 'sensitive mock reason' }] } }),
      step(2, 'started', 'codex-fix-long'),
      step(5, 'completed', 'codex-fix-long'),
      entry(7, { computeUsage: { runtime: 'remote', runner: 'pm-machine', wallTimeMs: 6000, queueMs: 0, provisioningMs: 3000, restoreMs: -1,
        cpuSeconds: null, peakMemoryBytes: 1024, avgMemoryBytes: null, costUsd: 0.123, costSource: 'provider_price' } }),
    ])!;
    expect(detail.facts).toEqual(expect.arrayContaining([
      { label: 'Runner', value: 'gpu', code: true }, { label: 'Configured agent image digest', value: digest, code: true },
      { label: 'Effective agent CLI', value: 'codex · 1.2.3', code: true }, { label: 'Spill from', value: 'local after 1s', code: false },
    ]));
    expect(detail.usage.map(fact => [fact.label, fact.value])).toEqual([
      ['Run wall time', '6s'], ['Queue time', '0s'], ['Provisioning time', '3s'], ['Peak memory', '1.0 KiB'], ['Estimated compute cost', '$0.12 (provider price)'],
    ]);
    expect(detail.attempts).toEqual([{ name: 'codex-fix-long', setup: [{ label: 'Connect to runner', status: 'Completed', at: at(5), durationMs: 3000 }], connection: [] }]);
    expect(JSON.stringify(detail)).not.toMatch(/sensitive mock reason|private.example|pm-machine/);
  });

  it.each([
    { used: '0.171.0', configured: '0.170.0', expected: [['Effective agent CLI', 'codex · 0.171.0'], ['Configured agent CLI', 'codex · 0.170.0']] },
    { used: '1.2.3', configured: '1.2.3', expected: [['Effective agent CLI', 'codex · 1.2.3']] },
    { used: '1.2.3', configured: '/mock/private/path', expected: [['Effective agent CLI', 'codex · 1.2.3']] },
    { used: null, configured: '1.2.3', expected: [['Configured agent CLI', 'codex · 1.2.3']] },
    { used: '/mock/private/path', configured: undefined, expected: [] },
  ])('keeps only independently valid CLI facts ($used / $configured)', ({ used, configured, expected }) => {
    const detail = runnerRunDetails([
      entry(0, { event: 'agent.runtime', agentRuntime: { agentAlias: 'codex', agentType: 'codex', cliVersion: used, configuredCliVersion: configured, image: 'configured-registry.example:latest' } }),
      step(1, 'started', 'current'),
    ])!;
    expect(detail.facts.filter(fact => fact.label.endsWith(' agent CLI')).map(fact => [fact.label, fact.value])).toEqual(expected);
    expect(JSON.stringify(detail)).not.toMatch(/mock\/private/);
  });

  it('never pairs across containers or physical runners and keeps unpaired started/failed evidence', () => {
    const detail = runnerRunDetails([
      step(1, 'started', 'one', 'host-a'), step(2, 'completed', 'two', 'host-a'), step(3, 'completed', 'one', 'host-b'),
      step(4, 'failed', 'one', 'host-a'), step(5, 'started', 'one', 'host-a', 'clone'), step(6, 'progress', 'one', 'host-a', 'clone'),
      step(7, 'started'), step(8, 'failed'),
      step(10, 'started', 'one', 'host-a', 'pull'), step(9, 'completed', 'one', 'host-a', 'pull'),
    ])!;
    const [one, two, unnamed] = detail.attempts;
    expect(one.setup.map(row => [row.status, row.durationMs])).toEqual([['Failed', 3000], ['Completed', undefined], ['Started', undefined], ['Completed', undefined]]);
    expect(two.setup).toMatchObject([{ status: 'Completed' }]);
    expect(two.setup[0].durationMs).toBeUndefined();
    expect(unnamed.setup.map(row => [row.status, row.durationMs])).toEqual([['Started', undefined], ['Failed', undefined]]);
  });

  it('uses the same-attempt configured provider runner when explicit placement and usage are absent', () => {
    const completion = {
      step: 'machine', status: 'completed', run: 'current', runner: 'fly-staging', detail: 'opaque-provider-machine-only',
    };
    const detail = runnerRunDetails([
      step(1, 'started', 'old', 'fly-previous', 'machine'),
      step(2, 'started', 'current', 'fly-staging', 'machine'),
      entry(3, { event: 'agent.runner.startup', remoteRunner: completion }),
      step(4, 'started', 'current', 'pm-current'),
    ])!;
    expect(detail.facts).toEqual([{ label: 'Runner', value: 'fly-staging', code: true }]);
    expect(JSON.stringify(detail)).not.toMatch(/opaque-provider-machine-only|pm-current|fly-previous/);
  });

  it('labels observations without borrowing identity from another named attempt', () => {
    const detail = runnerRunDetails([
      entry(0, { event: 'agent.runner', agentRunner: { runner: 'fly-previous', run: 'old', spilled: { from: 'old-runner', afterMs: 1000 } } }),
      step(1, 'completed', 'old', 'fly-previous', 'machine'),
      step(2, 'started', 'current', 'pm-current'),
    ])!;
    expect(detail.facts).toEqual([{ label: 'Observed runner', value: 'pm-current', code: true }]);
  });

  it('does not resolve a provider identity from ambiguous or unnamed attempt metadata', () => {
    const detail = runnerRunDetails([
      step(1, 'started', 'current', 'fly-first', 'machine'), step(2, 'started', 'current', 'fly-other', 'machine'),
      step(3, 'completed', undefined, 'fly-unnamed', 'machine'), step(4, 'started', 'current', 'pm-current'),
    ])!;
    expect(detail.facts).toEqual([{ label: 'Observed runner', value: 'pm-current', code: true }]);
  });

  it('derives outages only from valid recorded times and does not treat emulation as a host snapshot', () => {
    const group = runnerRunDetails([
      entry(1, { event: 'agent.runner.emulation', remoteRunner: { runner: 'host-a', run: 'one', architecture: 'arm64' } }),
      entry(2, { event: 'agent.runner.connection', remoteRunner: { runner: 'host-a', run: 'one', state: 'disconnected', since: at(2) } }),
      entry(5, { event: 'agent.runner.connection', remoteRunner: { runner: 'host-a', run: 'one', state: 'reconnected', since: at(2) } }),
      entry(6, { event: 'agent.runner.connection', remoteRunner: { runner: 'host-a', run: 'one', state: 'revoked', since: at(8) } }),
      { metadata: { event: 'agent.runner.connection', remoteRunner: { runner: 'host-a', run: 'one', state: 'lost', since: 'invalid' } } },
    ])!.attempts[0];
    expect(group.emulatedArchitecture).toBe('arm64');
    expect(group.connection.map(row => [row.label, row.at, row.durationMs])).toEqual([
      ['Disconnected', at(2), undefined], ['Reconnected', at(5), 3000], ['Runner revoked', at(6), undefined], ['Connection lost', undefined, undefined],
    ]);
  });

  it('reports only observed holder release without turning a lease lapse into confirmed removal', () => {
    const teardown = (seconds: number, run: string | undefined, outcome: string, slotReleased?: boolean) => entry(seconds,
      { event: 'agent.runner.teardown', remoteRunner: { runner: 'configured-parent', run, outcome, slotReleased } });
    const detail = runnerRunDetails([
      step(1, 'started', 'first', 'pm-one'), step(2, 'started', 'second', 'pm-two'),
      teardown(3, 'first', 'confirmed'), teardown(4, 'second', 'lease_elapsed', true),
      teardown(5, 'third', 'unconfirmed'), teardown(6, 'fourth', 'confirmed', true),
      teardown(7, 'ignored', 'vendor_error_secret', true), teardown(8, undefined, 'confirmed', true),
      teardown(9, 'fifth', 'lease_elapsed'), teardown(10, 'second', 'provider_machine_removed'),
    ])!;
    expect(detail.facts).toEqual([{ label: 'Observed runner', value: 'pm-two', code: true }]);
    expect(detail.attempts.map(({ name, teardown }) => [name, teardown])).toEqual([
      ['first', [{ label: 'Execution confirmed gone', at: at(3) }]],
      ['second', [{ label: 'Lease elapsed; removal not confirmed; admission holder released', at: at(4) },
        { label: 'Provider confirmed the ephemeral machine is gone', at: at(10) }]],
      ['third', [{ label: 'Removal not confirmed', at: at(5) }]],
      ['fourth', [{ label: 'Execution confirmed gone; admission holder released', at: at(6) }]],
      ['fifth', [{ label: 'Lease elapsed; removal not confirmed', at: at(9) }]],
    ]);
  });

  it('keeps a measured remote run usable when it never recorded a runner name', () => {
    const detail = runnerRunDetails([entry(2, { computeUsage: {
      runtime: 'remote', wallTimeMs: 2000, cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null,
    } })])!;
    expect(detail.facts).toEqual([{ label: 'Execution runtime', value: 'Remote runner', code: false }]);
    expect(detail.usage).toEqual([{ label: 'Run wall time', value: '2s', code: false }]);
  });

  it('does not open a second consumption panel for an ordinary run with no runner evidence', () => {
    expect(runnerRunDetails([
      entry(1, { event: 'agent.runtime', agentRuntime: { agentAlias: 'x', agentType: 'codex', cliVersion: '1.2.3', image: 'registry.example/tag' } }),
      entry(2, { computeUsage: { runtime: 'docker', wallTimeMs: 2000, cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null } }),
    ])).toBeNull();
    expect(runnerRunDetails([])).toBeNull();
  });
});
