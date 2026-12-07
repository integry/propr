import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  FLY_ROLE_METADATA_KEY,
  FLY_UPDATE_GUARD_ROLE,
  FlyUpdateApiError,
  buildFlyMachineImageUpdate,
  buildFlyMachineRollback,
  createFlyMachineUpdateClient,
  flyMachineAppImage,
  flyMachinePreviousImage,
  flyPublicUrl,
  flyTokenAuthorization,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';

/**
 * The rollback guard (#4118): the one-click rollback for an update whose new
 * image never comes up. The rollback endpoint inside the instance cannot help
 * then: it runs on the Machine being replaced. So before switching, the
 * instance starts a small, short-lived Machine in the same app from the image
 * it runs now (known to boot), which:
 *
 *  - joins the app's HTTP service without health checks, so the Fly proxy can
 *    reach it while the instance is down; the page addresses it directly with
 *    the `fly-force-instance-id` header, at the app's public address;
 *  - rolls the instance back to the previous image on
 *    `POST /api/updates/fly/guard/rollback` with the one-time key the
 *    administrator's update request returned (only its hash is stored here);
 *  - refuses when the update came up (the rollback in Settings applies then)
 *    or the Machine no longer runs the update's image;
 *  - turns every other request away with 503 (the instance is restarting);
 *  - exits once the instance reports the new version, once a rollback it ran
 *    reports the previous one, or at its deadline; `auto_destroy` then removes it.
 *
 * Only `@propr/shared` and Node built-ins are imported: the guard must start
 * in a few hundred milliseconds and needs neither the database nor Redis.
 */

export const ROLLBACK_GUARD_PATH = '/api/updates/fly/guard';
export const ROLLBACK_GUARD_ENV = 'PROPR_UPDATE_GUARD';
/** The compiled entry in the app image (see docker/Dockerfile.app.prod: dist/ under /usr/src/app). */
export const ROLLBACK_GUARD_ENTRY = '/usr/src/app/dist/packages/api/services/proprUpdate/rollbackGuardMain.js';
export const ROLLBACK_GUARD_TOKEN_PATH = '/run/propr-update-guard/fly-token';
export const ROLLBACK_GUARD_ROLE = FLY_UPDATE_GUARD_ROLE;
/** How long the guard offers a rollback after the switch. The page gives up waiting after five minutes. */
export const ROLLBACK_GUARD_LIFETIME_MS = 30 * 60_000;

export interface RollbackGuardConfig {
  app: string;
  /** The Machine being updated. */
  machineId: string;
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  /** sha256 (hex) of the one-time rollback key. */
  keyHash: string;
  /** The port the instance (and this guard) listens on. */
  port: number;
  /** Epoch ms after which the guard exits. */
  deadlineAt: number;
}

/** What the update returns to the administrator's page: where the guard is, and the key it accepts. */
export interface RollbackGuardHandle {
  machineId: string;
  url: string;
  key: string;
  expiresAt: string;
}

export function hashRollbackKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function keyMatches(key: unknown, keyHash: string): boolean {
  if (typeof key !== 'string' || !key) return false;
  const given = Buffer.from(hashRollbackKey(key), 'hex');
  const expected = Buffer.from(keyHash, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The instance's HTTP services, without health checks or autostop, so the proxy routes to the guard while the instance is down. */
export function rollbackGuardServices(config: JsonRecord | undefined): { services: JsonRecord[]; port: number } | null {
  const services = Array.isArray(config?.services) ? config.services.filter(isRecord) : [];
  const http = services.filter(service => typeof service.internal_port === 'number');
  if (http.length === 0) return null;
  return {
    port: http[0].internal_port as number,
    services: http.map(service => {
      const rest: JsonRecord = { ...service };
      delete rest.checks;
      return { ...rest, autostop: 'off', autostart: false, min_machines_running: 0 };
    }),
  };
}

/** Body for `POST /v1/apps/<app>/machines`; null when the instance has no HTTP service to answer on. */
export function buildRollbackGuardMachine(input: {
  machine: FlyMachineSnapshot;
  config: Omit<RollbackGuardConfig, 'port'>;
  /** The token the guard rolls back with: a Fly secret by name, or the stored token's value. */
  token: { secretName: string } | { value: string };
}): { body: JsonRecord; port: number } | null {
  const routed = rollbackGuardServices(input.machine.config);
  if (!routed) return null;
  const config: RollbackGuardConfig = { ...input.config, port: routed.port };
  const tokenFile = 'secretName' in input.token
    ? { guest_path: ROLLBACK_GUARD_TOKEN_PATH, secret_name: input.token.secretName }
    : { guest_path: ROLLBACK_GUARD_TOKEN_PATH, raw_value: Buffer.from(input.token.value, 'utf8').toString('base64') };
  return {
    port: routed.port,
    body: {
      ...(input.machine.region ? { region: input.machine.region } : {}),
      skip_launch: false,
      config: {
        image: input.config.fromImage,
        init: { exec: ['node', ROLLBACK_GUARD_ENTRY] },
        env: { [ROLLBACK_GUARD_ENV]: JSON.stringify(config), NODE_ENV: 'production' },
        files: [tokenFile],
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
}

export function createFlyAppMachinesClient(options: { app: string; token: string; baseUrl: string; fetchImpl?: typeof fetch }): FlyAppMachinesClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const authorization = flyTokenAuthorization(options.token);
  const base = `${options.baseUrl.replace(/\/+$/, '')}/v1/apps/${encodeURIComponent(options.app)}/machines`;
  const call = async (method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<string> => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: { Authorization: authorization, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) throw new FlyUpdateApiError(response.status, `Fly Machines API ${method} machines${path} failed with HTTP ${response.status}${text.trim() ? `: ${text.trim().slice(0, 200)}` : ''}`);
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
      await call('GET', `/${encodeURIComponent(machine.id)}/wait?${query}`, undefined, (timeoutSeconds + 10) * 1000);
    },
    async destroyMachine(machineId) {
      await call('DELETE', `/${encodeURIComponent(machineId)}?force=true`);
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
  token: { secretName: string } | { value: string };
  now: number;
}): Promise<RollbackGuardHandle | null> {
  const key = randomBytes(32).toString('base64url');
  const deadlineAt = input.now + ROLLBACK_GUARD_LIFETIME_MS;
  const built = buildRollbackGuardMachine({
    machine: input.machine,
    token: input.token,
    config: {
      app: input.app, machineId: input.machine.id, fromImage: input.fromImage, toImage: input.toImage,
      fromVersion: input.fromVersion, toVersion: input.toVersion, keyHash: hashRollbackKey(key), deadlineAt,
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

// ---------------------------------------------------------------------------
// The guard process
// ---------------------------------------------------------------------------

export interface RollbackGuardDeps {
  config: RollbackGuardConfig;
  /** Machines API client for the instance's Machine. */
  client: FlyMachineUpdateClient;
  /** The version the instance's /health reports, or null while it does not answer. */
  instanceVersion(): Promise<string | null>;
  now?: () => number;
  exit?: () => void;
  log?: (message: string) => void;
}

export interface RollbackGuard {
  handle(req: { method: string; path: string; body: unknown }): Promise<{ status: number; body: unknown }>;
  /** One watch step; resolves true when the guard is done. */
  watch(): Promise<boolean>;
}

/** The guard's decisions, without the HTTP server (tested directly). */
export function createRollbackGuard(deps: RollbackGuardDeps): RollbackGuard {
  const { config } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (message => console.log(`[update-guard] ${message}`));
  let rollback: { startedAt: string } | null = null;
  let inFlight: Promise<{ status: number; body: unknown }> | null = null;

  const rollbackRecord = (startedAt: string) => ({
    phase: 'rolling_back', action: 'rollback',
    fromImage: config.toImage, toImage: config.fromImage,
    fromVersion: config.toVersion, toVersion: config.fromVersion,
    startedAt,
  });

  const rollBack = async (): Promise<{ status: number; body: unknown }> => {
    if (rollback) return { status: 202, body: { update: rollbackRecord(rollback.startedAt) } };
    if (config.toVersion && await deps.instanceVersion().catch(() => null) === config.toVersion) {
      return { status: 409, body: { code: 'UPDATE_RUNNING', error: `The instance came up on ${config.toVersion}: roll back from Settings instead.` } };
    }
    let machine: FlyMachineSnapshot;
    try {
      machine = await deps.client.getMachine();
    } catch (error) {
      return { status: 502, body: { code: 'FLY_API_FAILED', error: `Reading the Machine failed: ${(error as Error).message}` } };
    }
    if (flyMachineAppImage(machine.config) !== config.toImage) {
      return { status: 409, body: { code: 'MACHINE_CHANGED', error: `Machine ${config.machineId} no longer runs ${config.toImage}; nothing was changed.` } };
    }
    const update = flyMachinePreviousImage(machine.config) === config.fromImage
      ? buildFlyMachineRollback(machine)
      : buildFlyMachineImageUpdate(machine, config.fromImage, { recordPrevious: false });
    try {
      await deps.client.updateMachine(update.body);
    } catch (error) {
      return { status: 502, body: { code: 'FLY_API_FAILED', error: `Rolling back the Machine image failed: ${(error as Error).message}` } };
    }
    rollback = { startedAt: new Date(now()).toISOString() };
    log(`rolled Machine ${config.machineId} back from ${config.toImage} to ${config.fromImage}`);
    return { status: 202, body: { update: rollbackRecord(rollback.startedAt) } };
  };

  return {
    async handle(req) {
      if (req.path === ROLLBACK_GUARD_PATH && req.method === 'GET') {
        return { status: 200, body: { guard: true, machineId: config.machineId, fromImage: config.fromImage, toImage: config.toImage, rolledBack: rollback !== null } };
      }
      if (req.path === `${ROLLBACK_GUARD_PATH}/rollback` && req.method === 'POST') {
        const key = isRecord(req.body) ? req.body.key : undefined;
        if (!keyMatches(key, config.keyHash)) return { status: 403, body: { code: 'GUARD_KEY_INVALID', error: 'The rollback key is not the one this update issued.' } };
        // One rollback at a time; a retry while it runs gets the same answer.
        inFlight ??= rollBack().finally(() => { inFlight = null; });
        return inFlight;
      }
      return { status: 503, body: { error: 'ProPR is restarting for an update; retry shortly.' } };
    },
    async watch() {
      if (now() >= config.deadlineAt) {
        log('deadline reached; exiting');
        return true;
      }
      const version = await deps.instanceVersion().catch(() => null);
      const settled = rollback ? config.fromVersion : config.toVersion;
      if (version && settled && version === settled) {
        log(rollback ? `instance back on ${version}; exiting` : `instance came up on ${version}; exiting`);
        return true;
      }
      return false;
    },
  };
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, fly-force-instance-id',
  'Access-Control-Max-Age': '600',
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4096) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    return null;
  }
}

/** Serves the guard on its port and runs the watch until it is done. */
export function serveRollbackGuard(guard: RollbackGuard, options: { port: number; host?: string; watchIntervalMs?: number; exit: () => void }): Server {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0];
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS).end();
        return;
      }
      const body = req.method === 'POST' ? await readBody(req) : null;
      const answer = await guard.handle({ method: req.method ?? 'GET', path, body });
      res.writeHead(answer.status, {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(answer.status === 503 ? { 'Retry-After': '5' } : {}),
      });
      res.end(JSON.stringify(answer.body));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500, CORS_HEADERS);
      res.end();
    });
  });
  server.listen(options.port, options.host ?? '::');
  const timer = setInterval(() => {
    void guard.watch().then(done => {
      if (!done) return;
      clearInterval(timer);
      server.close();
      options.exit();
    });
  }, options.watchIntervalMs ?? 5_000);
  server.once('close', () => clearInterval(timer));
  return server;
}

/** The guard process: configuration from the environment, the token from its file. */
export function runRollbackGuardFromEnv(env: NodeJS.ProcessEnv = process.env): Server {
  const raw = env[ROLLBACK_GUARD_ENV];
  if (!raw) throw new Error(`${ROLLBACK_GUARD_ENV} is not set`);
  const config = JSON.parse(raw) as RollbackGuardConfig;
  const token = readFileSync(ROLLBACK_GUARD_TOKEN_PATH, 'utf8').trim();
  const client = createFlyMachineUpdateClient({ app: config.app, machineId: config.machineId, token, baseUrl: 'http://_api.internal:4280' });
  const instanceUrl = `http://${config.machineId}.vm.${config.app}.internal:${config.port}/health`;
  const guard = createRollbackGuard({
    config,
    client,
    instanceVersion: async () => {
      const response = await fetch(instanceUrl, { signal: AbortSignal.timeout(4_000) });
      if (!response.ok) return null;
      const body = await response.json().catch(() => ({})) as { version?: unknown };
      return typeof body.version === 'string' ? body.version : null;
    },
  });
  console.log(`[update-guard] guarding the update of Machine ${config.machineId} to ${config.toImage}; rollback to ${config.fromImage} until ${new Date(config.deadlineAt).toISOString()}`);
  return serveRollbackGuard(guard, { port: config.port, exit: () => process.exit(0) });
}
