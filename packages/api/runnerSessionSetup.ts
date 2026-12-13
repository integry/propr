import type { Server as HttpServer } from 'node:http';
import type { Knex } from 'knex';
import type { Redis } from 'ioredis';
import {
  RemoteRunnerService,
  RunnerSessionHub,
  announceRunnerChange,
  closeLocalRunnerConnections,
  createRedisRunnerFenceSchedule,
  createRedisRunnerSessionDirectory,
  createRedisRunnerSessionWatch,
  fenceAgentRunnerHolders,
  loadRunnerHostPrivateKey,
  logger,
  opensshPrivateKey,
  setProcessRunnerSessionHub,
  setRunnerRevocationPublisher,
} from '@propr/core';
import { attachRunnerSockets } from './runnerSockets.js';

/** Where revocations are announced to every API process, so the one holding the runner's session closes it. */
export const RUNNER_REVOCATION_CHANNEL = 'propr:runner-revocations';

/**
 * The internal base URL other processes reach this API process at, recorded
 * with each runner session it holds: `PROPR_RUNNER_SESSION_URL` (set it per
 * process when several API processes run), else `PROPR_INTERNAL_API_URL`.
 * With neither set nothing is advertised, and a worker uses its own
 * `PROPR_INTERNAL_API_URL` (default `http://api:4000`): a loopback address
 * here would name the worker's own host, not this API.
 */
export function runnerSessionAdvertiseUrl(environment: NodeJS.ProcessEnv): string {
  return (environment.PROPR_RUNNER_SESSION_URL?.trim()
    || environment.PROPR_INTERNAL_API_URL?.trim()
    || '').replace(/\/+$/, '');
}

/** Closes this process's session of each runner revoked through any API process. */
function subscribeToRevocations(redis: Redis): () => Promise<void> {
  const subscriber = redis.duplicate();
  subscriber.on('error', (error: Error) => logger.debug({ err: error.message }, '[runners] Runner revocation subscriber error'));
  subscriber.on('message', (channel: string, message: string) => {
    if (channel !== RUNNER_REVOCATION_CHANNEL) return;
    let notice: { runnerId?: unknown; reason?: unknown };
    try { notice = JSON.parse(message) as typeof notice; } catch { return; }
    if (typeof notice.runnerId !== 'string') return;
    const reason = typeof notice.reason === 'string' ? notice.reason : 'Runner revoked';
    // The hub registers each session it holds there; one held elsewhere is not affected.
    void closeLocalRunnerConnections(notice.runnerId, reason);
  });
  subscriber.subscribe(RUNNER_REVOCATION_CHANNEL).catch((error: Error) => {
    // Without the notice, a revoked runner's session here still closes on its next refresh and opens no new channel.
    logger.warn({ err: error.message }, '[runners] Could not subscribe to runner revocations');
  });
  return async () => { subscriber.disconnect(); };
}

/**
 * Starts accepting dial-out runner sessions on `server`, and makes the hub the
 * one a worker in this process (all-in-one) reaches runners through.
 */
export function startRunnerSessions(options: {
  server: HttpServer;
  database: Knex;
  redis: Redis;
  environment?: NodeJS.ProcessEnv;
}): { hub: RunnerSessionHub; close(): Promise<void> } {
  const environment = options.environment ?? process.env;
  const service = new RemoteRunnerService({ database: options.database, environment });
  const announce = (change: 'connected' | 'disconnected', runner: { id: string; name: string; kind: string; providerPlugin: string | null }) => {
    void announceRunnerChange(change, runner, options.database).catch(error => logger.debug({ runnerId: runner.id, change, err: String(error) }, '[runners] Runner event not delivered'));
  };
  const hub = new RunnerSessionHub({
    hostKey: async () => opensshPrivateKey(await loadRunnerHostPrivateKey(options.database, environment)),
    authenticate: attempt => service.authenticateConnection(attempt),
    // Each recorded change is also a runner event: the journal (for plugins) and the Runners page.
    onConnected: async runnerId => {
      const runner = await service.recordConnected(runnerId);
      announce('connected', runner);
    },
    onDisconnected: async runnerId => {
      const runner = await service.getRunner(runnerId);
      await service.recordDisconnected(runnerId);
      if (runner) announce('disconnected', runner);
    },
    fenceHolders: (runnerId, scope) => fenceAgentRunnerHolders(runnerId, { enrolled: true, admittedUntil: scope.admittedUntil }),
    isActive: runnerId => service.isActive(runnerId),
    directory: createRedisRunnerSessionDirectory(options.redis),
    fences: createRedisRunnerFenceSchedule(options.redis),
    watches: createRedisRunnerSessionWatch(options.redis),
    advertiseUrl: runnerSessionAdvertiseUrl(environment),
  });
  setProcessRunnerSessionHub(hub);
  const unsubscribe = subscribeToRevocations(options.redis);
  setRunnerRevocationPublisher(async (runnerId, reason) => {
    await options.redis.publish(RUNNER_REVOCATION_CHANNEL, JSON.stringify({ runnerId, reason }));
  });
  const sockets = attachRunnerSockets(options.server, { hub, environment });
  return {
    hub,
    async close() {
      sockets.close();
      setRunnerRevocationPublisher(undefined);
      await unsubscribe();
      await hub.close();
      setProcessRunnerSessionHub(undefined);
    },
  };
}
