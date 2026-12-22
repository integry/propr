/**
 * `/api/config/agent-tank/usage` and `/status` never wait for a usage probe.
 *
 * A remote probe takes a Sprite or Fly Machine and can run for ten seconds or
 * more. The sidebar reads `/usage` on every page load, so once the bundled
 * cache expires the route must answer at once with the last-known rows (marked
 * stale), start the refresh in the background, and announce the new snapshot
 * when it lands. Only the operator's refresh waits for the probe.
 *
 * The real runner, last-known view and usage projection are used; only Docker
 * (held open to keep the probe in flight), the configuration and the event
 * publisher are stand-ins.
 */

import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';

await mock.module('../../core/src/utils/logger.js', {
  defaultExport: { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {} },
});

let dockerRuns = 0;
let dockerGate: Promise<void> | undefined;
let dockerOutput = '';
await mock.module('../../core/src/claude/docker/dockerExecutor.js', {
  namedExports: {
    executeDockerCommand: async () => {
      dockerRuns += 1;
      if (dockerGate) await dockerGate;
      return { exitCode: 0, stdout: dockerOutput, stderr: '', messageTimestamps: new Map() };
    },
  },
});

const credentialRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-tank-nonblocking-'));
const claudeHome = path.join(credentialRoot, 'claude');
fs.mkdirSync(claudeHome);
after(() => fs.rmSync(credentialRoot, { recursive: true, force: true }));

const realConfigPaths = await import('../../core/src/config/agentConfigPaths.js');
await mock.module('../../core/src/config/configManager.js', {
  namedExports: {
    loadAgentTankSettings: async () => ({ mode: 'bundled', enabled: true, url: '' }),
    loadAgents: async () => [{
      id: 'claude', type: 'claude', alias: 'claude', enabled: true,
      dockerImage: 'propr/agent:test', configPath: claudeHome, supportedModels: [],
    }],
    resolveConfigPath: realConfigPaths.resolveConfigPath,
    resolveCodexConfigPath: realConfigPaths.resolveCodexConfigPath,
  },
});

await mock.module('../../core/src/agents/AgentRegistry.js', {
  namedExports: {
    AgentRegistry: {
      getInstance: () => ({
        ensureInitialized: async () => {},
        getAllAgents: () => [{ config: { dockerImage: 'propr/agent:test' } }],
      }),
    },
  },
});

let usageAnnouncements = 0;
await mock.module('../../core/src/utils/eventPublisher.js', {
  namedExports: {
    getEventPublisher: () => ({ publishUsageUpdate: async () => { usageAnnouncements += 1; return true; } }),
  },
});

const runner = await import('../../core/src/services/agentTankBundledRunner.js');
const { hasAgentTankStatuses, hasUsableAgentTankStatuses, parseAgentTankStatusMap } =
  await import('../../core/src/services/agentTankTypes.js');

let refreshCalls = 0;
await mock.module('@propr/core', {
  namedExports: {
    loadAgentTankSettings: async () => ({ mode: 'bundled', enabled: true, url: '' }),
    // What `getAllStatuses` does in bundled mode without `refresh`.
    getAgentTankStatuses: async (options?: { refresh?: boolean; cacheOnly?: boolean }) => {
      if (options?.cacheOnly) return runner.getCachedBundledStatuses({ maxAgeMs: Number.MAX_SAFE_INTEGER });
      if (!options?.refresh) return runner.readBundledStatusesWithoutWaiting();
      refreshCalls += 1;
      return runner.refreshBundledStatuses({ force: true, operator: true });
    },
    readBundledStatusesWithoutWaiting: runner.readBundledStatusesWithoutWaiting,
    getBundledUsageView: runner.getBundledUsageView,
    getBundledAgentTankProbeIssue: runner.getBundledAgentTankProbeIssue,
    bundledAgentTankAvailability: async () => ({ usable: true, agents: 1, transports: ['docker'] }),
    observeAgentTankUsageSnapshot: async () => {},
    getEventPublisher: () => ({ publishUsageUpdate: async () => true }),
    hasAgentTankStatuses,
    hasUsableAgentTankStatuses,
    parseAgentTankStatusMap,
    readAgentTankUsageHistory: async () => ({ enabled: true, source: 'propr', agents: [] }),
  },
});

const { createAgentTankRoutes } = await import('../routes/configRoutesAgentTank.js');

/** The fields of the usage, status and refresh answers these tests read. */
interface UsageBody {
  enabled?: boolean;
  agents?: Record<string, { usage?: { session?: { percent?: number } } }>;
  measuredAt?: Record<string, string>;
  stale?: string[];
  detail?: string;
  [key: string]: unknown;
}

function responseSpy() {
  return {
    statusCode: 200,
    body: undefined as UsageBody | undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: UsageBody) { this.body = payload; return this; },
  };
}

function claudeOutput(percent: number): string {
  return JSON.stringify({ claude: { name: 'claude', usage: { session: { percent } } } });
}

/** Polls until `done()` holds, for up to a quarter second. */
async function eventually(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i += 1) await new Promise(resolve => setTimeout(resolve, 5));
}

/** Resolves with the route's answer, or 'waited' if it is still holding the request. */
async function answersWithoutWaiting(handler: (res: ReturnType<typeof responseSpy>) => Promise<void>) {
  const res = responseSpy();
  const answered = handler(res).then(() => 'answered' as const);
  const outcome = await Promise.race([answered, new Promise<'waited'>(resolve => setTimeout(() => resolve('waited'), 200))]);
  return { outcome, res };
}

test('with an expired cache and a probe in flight, /usage answers at once with the last-known rows', async t => {
  // Advance only the cache clock. A busy runner must not expire the fresh
  // result again while the test waits for the real, asynchronous announcement.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  process.env.DOCKER_HOST = 'unix:///var/run/docker.sock';
  process.env.PROPR_CONTAINERIZED = '0';
  process.env.AGENT_TANK_BUNDLED_CACHE_TTL_MS = '20';
  runner.clearBundledAgentTankCache();
  try {
    const routes = createAgentTankRoutes();

    // A first measurement, recorded as last known.
    dockerOutput = claudeOutput(42);
    await routes.postAgentTankRefresh({} as never, responseSpy() as never);
    assert.equal(dockerRuns, 1);

    // The cache expires; the next probe hangs like a slow remote one.
    t.mock.timers.tick(40);
    let releaseProbe!: () => void;
    dockerGate = new Promise<void>(resolve => { releaseProbe = resolve; });
    dockerOutput = claudeOutput(57);
    usageAnnouncements = 0;
    refreshCalls = 0;

    const usage = await answersWithoutWaiting(res => routes.getAgentTankUsage({} as never, res as never));
    assert.equal(usage.outcome, 'answered', '/usage must not wait for the probe');
    assert.ok(usage.res.body);
    assert.equal(usage.res.body.enabled, true);
    assert.equal(usage.res.body.agents?.claude?.usage?.session?.percent, 42, 'the last-known row is returned');
    assert.deepEqual(usage.res.body.stale, ['claude'], 'past the cache TTL the row is marked stale');
    assert.ok(usage.res.body.measuredAt?.claude);
    assert.match(String(usage.res.body.detail), /still running/);
    assert.deepEqual(usage.res.body.staleDetails, { claude: usage.res.body.detail });
    assert.deepEqual(usage.res.body.staleProbeOnly, ['claude']);
    await eventually(() => dockerRuns >= 2);
    assert.equal(dockerRuns, 2, 'the read started a refresh in the background');

    const status = await answersWithoutWaiting(res => routes.getAgentTankStatus({} as never, res as never));
    assert.equal(status.outcome, 'answered', '/status must not wait for the probe either');
    assert.deepEqual(status.res.body, { available: true, mode: 'bundled' });
    assert.equal(dockerRuns, 2, 'reads join the refresh in flight instead of starting another');
    assert.equal(refreshCalls, 0, 'display reads never take the waiting refresh path');

    // The probe lands: open sidebars are told, and the next read is current.
    releaseProbe();
    dockerGate = undefined;
    await eventually(() => usageAnnouncements > 0);
    assert.equal(usageAnnouncements, 1, 'the fresh result is announced for the usage socket snapshot');
    const fresh = responseSpy();
    await routes.getAgentTankUsage({} as never, fresh as never);
    assert.equal(fresh.body?.agents?.claude?.usage?.session?.percent, 57);
    assert.equal(fresh.body?.stale, undefined);
    assert.equal(fresh.body?.staleProbeOnly, undefined);
  } finally {
    dockerGate = undefined;
    runner.clearBundledAgentTankCache();
    delete process.env.DOCKER_HOST;
    delete process.env.PROPR_CONTAINERIZED;
    delete process.env.AGENT_TANK_BUNDLED_CACHE_TTL_MS;
  }
});

test('a manual refresh still waits for the probe', async () => {
  process.env.DOCKER_HOST = 'unix:///var/run/docker.sock';
  process.env.PROPR_CONTAINERIZED = '0';
  runner.clearBundledAgentTankCache();
  try {
    const routes = createAgentTankRoutes();
    let releaseProbe!: () => void;
    dockerGate = new Promise<void>(resolve => { releaseProbe = resolve; });
    dockerOutput = claudeOutput(10);
    const refresh = await answersWithoutWaiting(res => routes.postAgentTankRefresh({} as never, res as never));
    assert.equal(refresh.outcome, 'waited');
    releaseProbe();
    dockerGate = undefined;
    const res = responseSpy();
    await routes.postAgentTankRefresh({} as never, res as never);
    assert.deepEqual(res.body, { success: false, error: 'no_new_usage' }, 'the legacy response omits measurement timestamps');
  } finally {
    dockerGate = undefined;
    runner.clearBundledAgentTankCache();
    delete process.env.DOCKER_HOST;
    delete process.env.PROPR_CONTAINERIZED;
  }
});
