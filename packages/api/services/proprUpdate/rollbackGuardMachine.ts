import { randomBytes } from 'node:crypto';
import {
  FLY_ROLE_METADATA_KEY,
  FlyUpdateApiError,
  flyPublicUrl,
  flyTokenAuthorization,
  type FlyMachineSnapshot,
} from '@propr/shared';
import {
  ROLLBACK_GUARD_ENTRY,
  ROLLBACK_GUARD_ENV,
  ROLLBACK_GUARD_LIFETIME_MS,
  ROLLBACK_GUARD_ROLE,
  hashRollbackKey,
  isRecord,
  type JsonRecord,
  type RollbackGuardConfig,
  type RollbackGuardHandle,
} from './rollbackGuardConfig.js';

/** The rollback guard Machine (#4118): how it is built, started and removed through the Machines API; see rollbackGuard.ts. */

/** The guard's own service check: it listens (a TCP connect), nothing more. */
export const GUARD_LISTENING_CHECK: JsonRecord = { type: 'tcp', interval: '2s', timeout: '1s', grace_period: '1s' };

/**
 * The instance's HTTP services on the port the guard listens on, without
 * their health checks or autostop, so the proxy routes to the guard while
 * the instance is down. A service on another port is left out: the guard
 * could not answer there, so it would only take traffic from the instance.
 * Each gets a TCP check on the guard itself instead, so the proxy routes to
 * the guard only once it listens (for its first seconds it does not yet).
 */
export function rollbackGuardServices(config: JsonRecord | undefined): { services: JsonRecord[]; port: number } | null {
  const services = Array.isArray(config?.services) ? config.services.filter(isRecord) : [];
  const http = services.filter(service => typeof service.internal_port === 'number');
  if (http.length === 0) return null;
  const port = http[0].internal_port as number;
  return {
    port,
    services: http.filter(service => service.internal_port === port).map(service => {
      const rest: JsonRecord = { ...service };
      delete rest.checks;
      delete rest.http_checks;
      return { ...rest, autostop: 'off', autostart: false, min_machines_running: 0, checks: [GUARD_LISTENING_CHECK] };
    }),
  };
}

/**
 * The Fly token in the app secret `secretName`, from the env var Fly sets
 * from it in every Machine of the app (a container: when its `secrets` lists it).
 */
export function readFlyTokenSecret(env: NodeJS.ProcessEnv, secretName: string): string {
  const token = env[secretName]?.trim();
  if (!token) throw new Error(`The Fly secret ${secretName} is not set in this Machine's environment`);
  return token;
}

/** Body for `POST /v1/apps/<app>/machines`; null when the instance has no HTTP service to answer on. */
export function buildRollbackGuardMachine(input: {
  machine: FlyMachineSnapshot;
  config: Omit<RollbackGuardConfig, 'port'>;
  /**
   * The token the guard rolls back with: a Fly secret, by name. Its value is
   * never put in the guard's config, where `fly machine status -d` (or any
   * reader of the app's Machines) would show it. Fly sets every app secret as
   * an env var of each Machine, so the guard reads `process.env[secretName]`
   * ({@link readFlyTokenSecret}). It is never mounted with
   * `files[].secret_name`: Fly decodes such a secret as base64, and a raw
   * token is not, so Fly destroyed the guard before it started.
   */
  token: { secretName: string };
}): { body: JsonRecord; port: number } | null {
  const routed = rollbackGuardServices(input.machine.config);
  if (!routed) return null;
  if (!input.token?.secretName) throw new Error('The rollback guard reads its Fly token from a Fly secret; none was named');
  const config: RollbackGuardConfig = { ...input.config, port: routed.port, tokenSecret: input.token.secretName };
  return {
    port: routed.port,
    body: {
      ...(input.machine.region ? { region: input.machine.region } : {}),
      skip_launch: false,
      config: {
        image: input.config.image ?? input.config.fromImage,
        init: { exec: ['node', ROLLBACK_GUARD_ENTRY] },
        env: { [ROLLBACK_GUARD_ENV]: JSON.stringify(config), NODE_ENV: 'production' },
        services: routed.services,
        guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 },
        restart: { policy: 'no' },
        auto_destroy: true,
        metadata: { [FLY_ROLE_METADATA_KEY]: ROLLBACK_GUARD_ROLE, 'propr-update-guard-for': input.machine.id },
      },
    },
  };
}

/** The app-level Machines API calls the guard's lifecycle needs. */
export interface FlyAppMachinesClient {
  createMachine(body: JsonRecord): Promise<FlyMachineSnapshot>;
  waitStarted(machine: FlyMachineSnapshot, timeoutSeconds: number): Promise<void>;
  destroyMachine(machineId: string): Promise<void>;
  /**
   * Sets the app secret `name` (`POST /v1/apps/<app>/secrets/<name>`), without
   * a deploy: Machines created or updated later read it by name.
   */
  setAppSecret(name: string, value: string): Promise<void>;
  /** Removes the app secret `name`; nothing when there is none. */
  deleteAppSecret(name: string): Promise<void>;
}

export function createFlyAppMachinesClient(options: { app: string; token: string; baseUrl: string; fetchImpl?: typeof fetch }): FlyAppMachinesClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const authorization = flyTokenAuthorization(options.token);
  const app = `${options.baseUrl.replace(/\/+$/, '')}/v1/apps/${encodeURIComponent(options.app)}`;
  const base = `${app}/machines`;
  const call = async (method: string, path: string, body?: unknown, options: { timeoutMs?: number; root?: string } = {}): Promise<string> => {
    const { timeoutMs = 60_000, root = base } = options;
    const response = await fetchImpl(`${root}${path}`, {
      method,
      headers: { Authorization: authorization, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) throw new FlyUpdateApiError(response.status, `Fly Machines API ${method} ${root === base ? "machines" : ""}${path} failed with HTTP ${response.status}${text.trim() ? `: ${text.trim().slice(0, 200)}` : ''}`);
    return text;
  };
  return {
    async createMachine(body) {
      const parsed = JSON.parse(await call('POST', '', body)) as FlyMachineSnapshot;
      if (!parsed || typeof parsed.id !== 'string') throw new FlyUpdateApiError(200, 'Fly Machines API did not return the new Machine');
      return parsed;
    },
    async waitStarted(machine, timeoutSeconds) {
      const query = new URLSearchParams({ state: 'started', timeout: String(timeoutSeconds) });
      if (machine.instance_id) query.set('instance_id', machine.instance_id);
      await call('GET', `/${encodeURIComponent(machine.id)}/wait?${query}`, undefined, { timeoutMs: (timeoutSeconds + 10) * 1000 });
    },
    async destroyMachine(machineId) {
      await call('DELETE', `/${encodeURIComponent(machineId)}?force=true`);
    },
    async setAppSecret(name, value) {
      // The value goes in the request body only; the error message never carries it (Fly does not echo it).
      await call('POST', `/secrets/${encodeURIComponent(name)}`, { value }, { timeoutMs: 30_000, root: app });
    },
    async deleteAppSecret(name) {
      try {
        await call('DELETE', `/secrets/${encodeURIComponent(name)}`, undefined, { timeoutMs: 30_000, root: app });
      } catch (error) {
        if (!(error instanceof FlyUpdateApiError && error.status === 404)) throw error;
      }
    },
  };
}

/** Starts the guard Machine for an update; null when the instance has no HTTP service it could answer on. */
export async function launchRollbackGuard(input: {
  client: FlyAppMachinesClient;
  app: string;
  machine: FlyMachineSnapshot;
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  token: { secretName: string };
  now: number;
  /** Only watch the rollback to `fromImage` the instance is about to start, from the image it runs (`toImage`). */
  watchRollback?: boolean;
}): Promise<RollbackGuardHandle | null> {
  const key = randomBytes(32).toString('base64url');
  const deadlineAt = input.now + ROLLBACK_GUARD_LIFETIME_MS;
  const built = buildRollbackGuardMachine({
    machine: input.machine,
    token: input.token,
    config: {
      app: input.app, machineId: input.machine.id, fromImage: input.fromImage, toImage: input.toImage,
      fromVersion: input.fromVersion, toVersion: input.toVersion, keyHash: hashRollbackKey(key), deadlineAt,
      ...(input.watchRollback
        ? { image: input.toImage, watch: { rollbackStartedAt: new Date(input.now).toISOString(), instanceId: input.machine.instance_id ?? null } }
        : {}),
    },
  });
  if (!built) return null;
  const guard = await input.client.createMachine(built.body);
  try {
    // The rollback must be reachable before the instance goes down.
    await input.client.waitStarted(guard, 60);
  } catch (error) {
    await input.client.destroyMachine(guard.id).catch(() => undefined);
    throw error;
  }
  return { machineId: guard.id, url: flyPublicUrl(input.app), key, expiresAt: new Date(deadlineAt).toISOString() };
}
