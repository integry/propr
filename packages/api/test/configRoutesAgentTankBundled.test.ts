/**
 * Bundled Agent Tank readiness reporting.
 *
 * A bundled run can succeed while describing no usable usage: with only
 * OpenCode/Vibe enabled - or no enabled agent at all - the runner starts no
 * container and returns an empty map, and a provider Agent Tank failed to read
 * comes back as a status object carrying its error and empty usage. The Settings
 * radio group turns "available" into a green "Bundled Agent Tank ready", so
 * neither snapshot may be reported as available, and neither may be reported as
 * a successful forced refresh.
 *
 * The transport is mocked because the assertion is about how the route reads the
 * snapshot, not about Docker; the readiness predicate itself is the real one.
 */

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { hasAgentTankStatuses, hasUsableAgentTankStatuses, parseAgentTankStatusMap } = await import('../../core/src/services/agentTankTypes.js');

let snapshot: Record<string, unknown> | undefined;
const refreshCalls: Array<{ refresh?: boolean; cacheOnly?: boolean }> = [];
let freshSnapshot: Record<string, unknown> | undefined;
let support: { usable: boolean; agents: number; transports: string[]; reason?: string } = { usable: true, agents: 1, transports: ['docker'] };
let probeIssue: string | undefined;
let mode = 'bundled';
/** What the runner kept from earlier measurements (see `getBundledUsageView`). */
let lastKnownView: { agents: Record<string, unknown>; measuredAt: Record<string, string>; stale: string[] } = { agents: {}, measuredAt: {}, stale: [] };

await mock.module('@propr/core', {
  namedExports: {
    loadAgentTankSettings: async () => ({ mode, enabled: mode !== 'disabled', url: 'http://0.0.0.0:3456' }),
    readBundledStatusesWithoutWaiting: () => snapshot,
    getAgentTankStatuses: async (options?: { refresh?: boolean; cacheOnly?: boolean }) => {
      if (options) refreshCalls.push(options);
      return options?.refresh ? freshSnapshot ?? snapshot : snapshot;
    },
    getBundledUsageView: async (current: Record<string, unknown> | undefined) => ({
      ...lastKnownView,
      agents: { ...lastKnownView.agents, ...(current ?? {}) },
      ...(probeIssue && (lastKnownView.stale.length > 0 || (!current && !Object.keys(lastKnownView.agents).length)) ? { detail: probeIssue } : {}),
    }),
    observeAgentTankUsageSnapshot: async () => {},
    bundledAgentTankAvailability: async () => support,
    getBundledAgentTankProbeIssue: () => probeIssue,
    hasAgentTankStatuses,
    hasUsableAgentTankStatuses,
    parseAgentTankStatusMap,
    readAgentTankUsageHistory: async () => ({ enabled: true, source: 'propr', agents: [] }),
  },
});

const { createAgentTankRoutes } = await import('../routes/configRoutesAgentTank.js');

function responseSpy() {
  return {
    statusCode: 200,
    body: undefined as Record<string, unknown> | undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      this.body = payload;
      return this;
    },
  };
}

test('a bundled snapshot with no provider is not reported as ready', async () => {
  const routes = createAgentTankRoutes();
  snapshot = {};

  const status = responseSpy();
  await routes.getAgentTankStatus({} as never, status as never);
  assert.deepEqual(status.body, { available: false, mode: 'bundled', reason: 'no_supported_agents' });

  // Same evidence rule for the explicit operator refresh: nothing was refreshed.
  const refresh = responseSpy();
  await routes.postAgentTankRefresh({} as never, refresh as never);
  assert.deepEqual(refresh.body, { success: false, error: 'no_supported_agents' });
});

test('a bundled run that failed outright keeps its own reason', async () => {
  const routes = createAgentTankRoutes();
  snapshot = undefined;

  const status = responseSpy();
  await routes.getAgentTankStatus({} as never, status as never);
  assert.deepEqual(status.body, { available: false, mode: 'bundled', reason: 'bundled_run_failed' });

  const refresh = responseSpy();
  await routes.postAgentTankRefresh({} as never, refresh as never);
  assert.deepEqual(refresh.body, { success: false, error: 'bundled_run_failed' });
});

test('a bundled snapshot describing a provider stays available', async () => {
  const routes = createAgentTankRoutes();
  snapshot = { claude: { name: 'claude', lastUpdated: '2026-01-01T10:00:00Z', usage: { session: { percent: 12 } } } };
  freshSnapshot = { claude: { name: 'claude', lastUpdated: '2026-01-01T10:01:00Z', usage: { session: { percent: 13 } } } };
  refreshCalls.length = 0;

  const status = responseSpy();
  await routes.getAgentTankStatus({} as never, status as never);
  assert.deepEqual(status.body, { available: true, mode: 'bundled' });

  const refresh = responseSpy();
  await routes.postAgentTankRefresh({} as never, refresh as never);
  assert.deepEqual(refresh.body, { success: true });
  // The status probe never waits for a run; only the operator's refresh does.
  assert.deepEqual(refreshCalls, [{ cacheOnly: true }, { refresh: true }]);
  freshSnapshot = undefined;
});

test('a bundled snapshot whose every provider failed is not reported as ready', async () => {
  const routes = createAgentTankRoutes();
  // The upstream representation of a provider that could not be read: still a
  // status object, still keyed by the provider, but carrying no usage at all.
  snapshot = {
    claude: { name: 'claude', usage: {}, error: 'Timeout waiting for usage data' },
    codex: { name: 'codex', usage: {}, error: 'Not authenticated' },
  };

  const status = responseSpy();
  await routes.getAgentTankStatus({} as never, status as never);
  assert.deepEqual(status.body, { available: false, mode: 'bundled', reason: 'no_usage_data' });

  const refresh = responseSpy();
  await routes.postAgentTankRefresh({} as never, refresh as never);
  assert.deepEqual(refresh.body, { success: false, error: 'no_usage_data' });
});

test('a bundled snapshot with one working provider stays available despite another failing', async () => {
  const routes = createAgentTankRoutes();
  snapshot = {
    claude: { name: 'claude', lastUpdated: '2026-01-01T11:00:00Z', usage: { session: { percent: 12 } }, error: null },
    codex: { name: 'codex', usage: {}, error: 'Timeout waiting for usage data' },
  };

  const status = responseSpy();
  await routes.getAgentTankStatus({} as never, status as never);
  assert.deepEqual(status.body, { available: true, mode: 'bundled' });

  freshSnapshot = { ...snapshot, claude: { name: 'claude', lastUpdated: '2026-01-01T11:01:00Z', usage: { session: { percent: 13 } } } };
  const refresh = responseSpy();
  await routes.postAgentTankRefresh({} as never, refresh as never);
  assert.deepEqual(refresh.body, { success: true });
  freshSnapshot = undefined;
});

test('a provider status with no usage fields is not usable evidence', () => {
  // A key in the map only proves a provider was configured; readiness needs a
  // number that actually came back.
  assert.equal(hasAgentTankStatuses({ claude: { name: 'claude', usage: {} } }), true);
  assert.equal(hasUsableAgentTankStatuses({ claude: { name: 'claude', usage: {} } }), false);
  assert.equal(
    hasUsableAgentTankStatuses({ claude: { name: 'claude', usage: { session: { percent: 0 } } } }),
    true
  );
});

test('a failed bundled run carries the reason the runner recorded', async () => {
  const routes = createAgentTankRoutes();
  snapshot = undefined;
  probeIssue = 'The usage probe on sprites failed: Agent Tank exited with code 1 on Sprite propr-aux-1';
  try {
    const status = responseSpy();
    await routes.getAgentTankStatus({} as never, status as never);
    assert.deepEqual(status.body, { available: false, mode: 'bundled', reason: 'bundled_run_failed', detail: probeIssue });

    const usage = responseSpy();
    await routes.getAgentTankUsage({} as never, usage as never);
    assert.deepEqual(usage.body, { enabled: true, mode: 'bundled', error: 'bundled_run_failed', detail: probeIssue });
  } finally {
    probeIssue = undefined;
  }
});

test('without a runtime that can run the probe, status says why and starts no run', async () => {
  const routes = createAgentTankRoutes();
  const reason = 'Bundled Agent Tank runs its usage probe in a Docker container for the docker agent runtime, and no Docker daemon is reachable here.';
  support = { usable: false, agents: 2, transports: [], reason };
  refreshCalls.length = 0;
  try {
    const status = responseSpy();
    await routes.getAgentTankStatus({} as never, status as never);
    assert.deepEqual(status.body, { available: false, mode: 'bundled', reason: 'bundled_unsupported', detail: reason });
    assert.deepEqual(refreshCalls, []);
  } finally {
    support = { usable: true, agents: 1, transports: ['docker'] };
  }
});

test('detection does not offer bundled mode where no runtime can run it, and reports why', async (t) => {
  const routes = createAgentTankRoutes();
  const reason = 'No Docker daemon is reachable here.';
  mode = 'disabled';
  support = { usable: false, agents: 1, transports: [], reason };
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unreachable'); });
  try {
    const detect = responseSpy();
    await routes.getAgentTankDetect({} as never, detect as never);
    assert.deepEqual(detect.body, {
      detected: false, reason: 'bundled_unsupported', bundled: { supported: false, transports: [], reason },
    });

    support = { usable: true, agents: 1, transports: ['sprites'] };
    const offered = responseSpy();
    await routes.getAgentTankDetect({} as never, offered as never);
    assert.deepEqual(offered.body, { detected: true, mode: 'bundled', bundled: { supported: true, transports: ['sprites'] } });
  } finally {
    mode = 'bundled';
    support = { usable: true, agents: 1, transports: ['docker'] };
  }
});

test('a bundled probe that measured nothing keeps the last known rows, marked stale, with the issue alongside', async () => {
  const routes = createAgentTankRoutes();
  snapshot = undefined;
  probeIssue = 'The usage probe waits for free fly-machines capacity so it never delays an agent run. No Fly Machine is free.';
  const claude = { name: 'claude', usage: { session: { percent: 42 } } };
  lastKnownView = { agents: { claude }, measuredAt: { claude: '2026-12-08T07:00:00.000Z' }, stale: ['claude'] };
  try {
    const usage = responseSpy();
    await routes.getAgentTankUsage({} as never, usage as never);
    assert.deepEqual(usage.body, {
      enabled: true, mode: 'bundled', agents: { claude },
      measuredAt: { claude: '2026-12-08T07:00:00.000Z' }, stale: ['claude'], detail: probeIssue,
    });
  } finally {
    probeIssue = undefined;
    lastKnownView = { agents: {}, measuredAt: {}, stale: [] };
  }
});

test('a bundled run that settled empty with a probe issue reads as never measured, not as nothing configured', async () => {
  const routes = createAgentTankRoutes();
  // A fresh instance whose only account, Claude, failed its token pre-refresh:
  // the run settles with an empty map, cached within the TTL, and no row was ever measured.
  snapshot = {};
  probeIssue = 'Claude Code credentials could not be refreshed, so its usage was not measured this time.';
  try {
    const usage = responseSpy();
    await routes.getAgentTankUsage({} as never, usage as never);
    assert.deepEqual(usage.body, { enabled: true, mode: 'bundled', error: 'bundled_run_failed', detail: probeIssue });
  } finally {
    probeIssue = undefined;
  }

  // Nothing configured to measure and no issue: the distinct empty state stays.
  const empty = responseSpy();
  await routes.getAgentTankUsage({} as never, empty as never);
  assert.deepEqual(empty.body, { enabled: true, mode: 'bundled', agents: {}, measuredAt: {} });
  snapshot = undefined;
});


test('manual refresh reports only new exact-account measurements, never an old fresh-cache timestamp', async () => {
  const routes = createAgentTankRoutes();
  const window = { type: 'weekly', used_percent: 36 };
  snapshot = { 'claude-work': { name: 'claude-work', accountProvider: 'claude', accountState: 'fresh',
    lastUpdated: new Date(Date.now() - 60_000).toISOString(), windows: [window], usage: {} } };
  const old = responseSpy();
  await routes.postAgentTankRefresh({} as never, old as never);
  assert.deepEqual(old.body, { success: false, error: 'no_new_usage' });
  freshSnapshot = { 'claude-work': { name: 'claude-work', accountProvider: 'claude', accountState: 'fresh',
    operatorRefreshVerified: true, lastUpdated: new Date(Date.now() - 59_000).toISOString(), windows: [window], usage: {} } };
  const updated = responseSpy();
  await routes.postAgentTankRefresh({} as never, updated as never);
  assert.deepEqual(updated.body, { success: true }, 'a fresh operator receipt is valid without comparing against the request clock');
  freshSnapshot = undefined;
});


test('external account refresh does not claim another daemon’s unscoped cache as a new measurement', async () => {
  const routes = createAgentTankRoutes();
  mode = 'external';
  snapshot = { 'codex-work': { name: 'codex-work', accountProvider: 'codex', accountState: 'fresh',
    lastUpdated: '2026-01-01T10:00:00Z', windows: [{ type: 'weekly', used_percent: 36 }], usage: {} } };
  freshSnapshot = { ...snapshot, standalone: { name: 'standalone', usage: { weekly: { percent: 11 } }, lastUpdated: '2026-01-01T11:00:00Z' } };
  try {
    const refresh = responseSpy();
    await routes.postAgentTankRefresh({} as never, refresh as never);
    assert.deepEqual(refresh.body, { success: false, error: 'no_new_usage' });
  } finally { mode = 'bundled'; freshSnapshot = undefined; }
});


test('an absent baseline or different account cannot verify an old external measurement', async () => {
  const routes = createAgentTankRoutes();
  mode = 'external';
  snapshot = undefined;
  const cached = { name: 'claude', usage: { session: { percent: 22 } }, lastUpdated: '2026-01-01T11:00:00Z' };
  try {
    freshSnapshot = { claude: cached };
    const missing = responseSpy();
    await routes.postAgentTankRefresh({} as never, missing as never);
    assert.deepEqual(missing.body, { success: false, error: 'no_new_usage' });
    snapshot = { claude: { ...cached, accountProvider: 'claude', accountState: 'fresh',
      accountScope: 'previous', windows: [{ type: 'weekly', used_percent: 36 }], lastUpdated: '2026-01-01T10:00:00Z' } };
    freshSnapshot = { claude: { ...snapshot.claude as object, accountScope: 'new', lastUpdated: '2026-01-01T11:00:00Z' } };
    const switched = responseSpy();
    await routes.postAgentTankRefresh({} as never, switched as never);
    assert.deepEqual(switched.body, { success: false, error: 'no_new_usage' });
  } finally { mode = 'bundled'; freshSnapshot = undefined; }
});

test('a bundled cold read can prove manual refresh via its own receipt, but not a passive or stale reading', async () => {
  const routes = createAgentTankRoutes();
  mode = 'bundled';
  snapshot = undefined;
  const candidate = { name: 'codex-work', accountProvider: 'codex', accountState: 'fresh',
    lastUpdated: '2026-01-01T10:00:00Z', windows: [{ type: 'weekly', used_percent: 36 }], usage: {} };
  try {
    freshSnapshot = { 'codex-work': candidate };
    const unverified = responseSpy();
    await routes.postAgentTankRefresh({} as never, unverified as never);
    assert.deepEqual(unverified.body, { success: false, error: 'no_new_usage' });

    freshSnapshot = { 'codex-work': { ...candidate, operatorRefreshVerified: true } };
    const cold = responseSpy();
    await routes.postAgentTankRefresh({} as never, cold as never);
    assert.deepEqual(cold.body, { success: true });

    freshSnapshot = { 'codex-work': { ...candidate, accountState: 'stale', operatorRefreshVerified: true } };
    const stale = responseSpy();
    await routes.postAgentTankRefresh({} as never, stale as never);
    assert.deepEqual(stale.body, { success: false, error: 'no_usage_data' });
  } finally { freshSnapshot = undefined; }
});

test('a newer cached external status is not a receipt for the external refresh', async () => {
  const routes = createAgentTankRoutes();
  mode = 'external';
  snapshot = { 'claude-work': { name: 'claude-work', accountProvider: 'claude', accountState: 'fresh',
    accountScope: 'same-login', lastUpdated: '2026-01-01T09:00:00Z', windows: [{ type: 'weekly', used_percent: 25 }], usage: {} } };
  freshSnapshot = { 'claude-work': { ...snapshot['claude-work'] as object, lastUpdated: '2026-01-01T10:00:00Z' } };
  try {
    const refresh = responseSpy();
    await routes.postAgentTankRefresh({} as never, refresh as never);
    assert.deepEqual(refresh.body, { success: false, error: 'no_new_usage' });
  } finally { mode = 'bundled'; freshSnapshot = undefined; }
});
