import type { RunnerStatus, RunnersStatusResponse } from '../../../api/runnersApi';

const noWait = { globalLimit: 0, agentCeiling: 0, runnerLimit: 0, recovering: 0, starting: 0 };

/** A runner with every field set to a quiet default; override what a test needs. */
export function runnerFixture(overrides: Partial<RunnerStatus> & { id: string }): RunnerStatus {
  return {
    kind: 'remote', builtIn: false, enabled: true, name: null, os: null, arch: null, emulated: null,
    connection: 'connected', lastSeenAt: '2026-12-13T17:00:00.000Z', capabilities: [],
    limits: { inferred: null, inferredSource: null, operator: null, effective: null },
    running: 0, waiting: 0, waitReasons: noWait, rate: null, rateSource: 'none', hourlyUsd: null,
    packages: null, load: null, enrolment: null, provider: null, machines: [], usedBy: [], health: 'ok', atLimitSince: null,
    ...overrides,
  };
}

export const macRunner = runnerFixture({
  id: 'mac-studio', name: 'Mac Studio', os: 'darwin', arch: 'arm64', emulated: true,
  capabilities: ['bindMounts', 'reattach'], limits: { inferred: 4, inferredSource: 'docker info: 12 CPUs, 64 GiB', operator: 2, effective: 2 },
  running: 2, waiting: 1, waitReasons: { ...noWait, runnerLimit: 1 },
  rate: { monthlyUsd: 120, billedWhileIdle: true }, rateSource: 'operator', hourlyUsd: 0.164,
  packages: { status: 'ready', activePackages: ['ffmpeg'] },
  load: { cpuCores: 3.2, cpuTotal: 12, memoryBytes: 6 * 1024 ** 3, memoryTotalBytes: 64 * 1024 ** 3, sampledAt: '2026-12-13T17:00:00.000Z' },
  enrolment: { runnerId: 'mac-studio', name: 'Mac Studio', state: 'active', publicKeyFingerprint: 'SHA256:9fZ2mQk1example', enrolmentTokenExpiresAt: null, enrolledAt: '2026-12-01T09:00:00.000Z', labels: ['macos'] },
  usedBy: ['claude', 'codex'],
});

export const gpuPool = runnerFixture({
  id: 'gpu-pool', kind: 'plugin', connection: 'not_applicable', lastSeenAt: null,
  limits: { inferred: 6, inferredSource: '3 machines × 2 runs', operator: null, effective: 6 },
  running: 1, rateSource: 'provider', hourlyUsd: 1.1,
  provider: { plugin: 'example-cloud', provider: 'gpu', mode: 'host', maxMachines: 3, minWarm: 0, runsPerMachine: 2, idleSeconds: 600, joinTimeoutSeconds: 300, settings: { region: 'eu-west' } },
  machines: [
    { provisioningId: 'prov-1', machineId: 'vm-7f3a', runnerId: 'gpu-pool-1', mode: 'host', state: 'ready', requestedAt: '2026-12-13T15:00:00.000Z', joinedAt: '2026-12-13T15:02:00.000Z', destroyedAt: null, ageSeconds: 7500, costUsd: 2.29, lastError: null },
    { provisioningId: 'prov-2', machineId: null, runnerId: null, mode: 'host', state: 'provisioning', requestedAt: '2026-12-13T17:04:00.000Z', joinedAt: null, destroyedAt: null, ageSeconds: 42, costUsd: null, lastError: null },
  ],
  usedBy: ['claude'],
});

export const dockerRunner = runnerFixture({
  id: 'docker', kind: 'docker', builtIn: true, connection: 'not_applicable', lastSeenAt: null, os: 'linux', arch: 'amd64',
  capabilities: ['bindMounts', 'restrictedNetwork', 'mcpRunnerForward', 'skills'],
  limits: { inferred: 3, inferredSource: 'docker info', operator: null, effective: 3 }, rateSource: 'rate_table', hourlyUsd: 0.05,
  packages: { status: 'ready', activePackages: [] }, usedBy: ['claude', 'codex'],
});

export const statusFixture: RunnersStatusResponse = {
  asOf: '2026-12-13T17:05:00.000Z',
  runners: [macRunner, gpuPool, dockerRunner],
  providerTypes: [{
    plugin: 'example-cloud', pluginName: 'Example Cloud', provider: 'gpu', name: 'GPU machines', description: 'GPU VMs in your account.',
    mode: 'host', priced: true, capabilities: { add: [], remove: [] },
    settings: { type: 'object', properties: { region: { type: 'string', label: 'Region', enum: ['eu-west', 'us-east'] }, size: { type: 'string', label: 'Machine size' } }, required: ['region'] } as never,
  }],
  atLimitAlertSeconds: 300,
};
