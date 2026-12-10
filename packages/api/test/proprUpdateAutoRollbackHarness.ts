/**
 * #4118: the rollback guard harness shared by proprUpdateAutoRollback.test.ts:
 * a guard for an update from OLD to NEW, with a stubbed Machine and clock.
 */
import {
  buildFlyMachineImageUpdate,
  type FlyMachineEvent,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import {
  createRollbackGuard,
  hashRollbackKey,
  type RollbackGuardConfig,
} from '../services/proprUpdate/rollbackGuard.js';

export const OLD = 'docker.io/propr/app:0.9.91@sha256:' + '1a'.repeat(32);
export const NEW = 'docker.io/propr/app:0.9.92@sha256:' + '2b'.repeat(32);
const SERVICE = { protocol: 'tcp', internal_port: 4000, ports: [{ port: 443, handlers: ['tls', 'http'] }], checks: [{ type: 'http', port: 4000, path: '/health' }] };
export const START = Date.parse('2026-12-09T10:00:00.000Z');
export const KEY = 'one-time-key';
export const TOKEN = { secretName: 'PROPR_FLY_UPDATE_TOKEN' };

export const exit = (at: number, code: number, requested = false, restarting = !requested): FlyMachineEvent => ({
  type: 'exit', status: 'stopped', source: 'flyd', timestamp: at,
  request: { exit_event: { exit_code: code, requested_stop: requested, restarting } },
});

/** An update's guard, from before the switch: the Machine on OLD, the update to NEW. */
export function updateGuard(options: { version?: string | null } = {}) {
  let clock = START;
  let machine: FlyMachineSnapshot = {
    id: 'm-1', region: 'iad', state: 'started', instance_id: 'inst-1',
    config: { image: OLD, services: [SERVICE], metadata: {} },
    image_ref: { registry: 'docker.io', repository: 'propr/app', tag: '0.9.91', digest: 'sha256:' + '1a'.repeat(32) },
  };
  let version: string | null = options.version ?? '0.9.91';
  let reachable = true;
  const updates: FlyMachineImageUpdate['body'][] = [];
  const logs: string[] = [];
  /** Each start request, and how many of the next ones Fly refuses. */
  const starts: number[] = [];
  let failStarts = 0;
  const config: RollbackGuardConfig = {
    app: 'my-propr', machineId: 'm-1', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92',
    keyHash: hashRollbackKey(KEY), port: 4000, deadlineAt: START + 30 * 60_000,
  };
  const guard = createRollbackGuard({
    config,
    client: {
      getMachine: async () => structuredClone(machine),
      // Like Fly: the update of a stopped Machine applies the config but leaves it stopped (G6).
      updateMachine: async body => { updates.push(body); machine = { ...machine, config: body.config }; return machine; },
      startMachine: async () => {
        starts.push(clock);
        if (failStarts > 0) {
          failStarts -= 1;
          throw new Error('Fly Machines API POST machine m-1 start failed with HTTP 500');
        }
        machine = { ...machine, state: 'started' };
      },
    },
    token: TOKEN,
    instanceVersion: async () => version,
    instanceHealthy: async () => version !== null,
    instanceReachable: async () => reachable,
    now: () => clock,
    log: message => logs.push(message),
  });
  const post = async (path: string) => guard.handle({ method: 'POST', path: `/api/updates/fly/guard/${path}`, body: { key: KEY } });
  return {
    guard, updates, logs, config, starts,
    setState: (state: string) => { machine = { ...machine, state }; },
    failNextStarts: (count: number) => { failStarts = count; },
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
    machine: () => machine,
    setVersion: (value: string | null) => { version = value; },
    setReachable: (value: boolean) => { reachable = value; },
    /** The instance switches its own Machine (start), and Fly stops it for that: a requested stop. */
    switchToUpdate: () => {
      machine = { ...machine, config: buildFlyMachineImageUpdate(machine, NEW).body.config, events: [exit(clock, 143, true)] };
      version = null;
    },
    /** An unrequested exit; `finalExit`: Fly's restarts are used up, so it reports `restarting: false`. */
    crash: (finalExit = false) => { machine = { ...machine, events: [exit(clock, 1, false, !finalExit), ...(machine.events ?? [])] }; },
    post,
    status: async () => (await post('rollback/status')).body as {
      rollback: { phase: string; automatic?: string } | null;
      update: { switched: boolean; exits: number; autoRollback: { reason: string; dueInMs: number; close: boolean } | null; canKeepWaiting: boolean; extended: boolean; cli: string };
    },
  };
}

/** Steps the guard's watch every 5 s for `ms`. */
export async function run(g: ReturnType<typeof updateGuard>, ms: number): Promise<boolean> {
  for (let elapsed = 0; elapsed < ms; elapsed += 5_000) {
    g.advance(5_000);
    if (await g.guard.watch()) return true;
  }
  return false;
}
