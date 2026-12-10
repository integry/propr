import type { Server as HttpServer } from 'node:http';
import type { Knex } from 'knex';
import type { Redis } from 'ioredis';
import {
  RemoteRunnerService,
  RunnerSessionHub,
  createRedisRunnerFenceSchedule,
  createRedisRunnerSessionDirectory,
  fenceAgentRunnerHolders,
  loadRunnerHostPrivateKey,
  opensshPrivateKey,
  setProcessRunnerSessionHub,
} from '@propr/core';
import { attachRunnerSockets } from './runnerSockets.js';

/**
 * The internal base URL other processes reach this API process at, recorded
 * with each runner session it holds: `PROPR_RUNNER_SESSION_URL` (set it per
 * process when several API processes run), else `PROPR_INTERNAL_API_URL`.
 */
export function runnerSessionAdvertiseUrl(environment: NodeJS.ProcessEnv, port: number): string {
  return (environment.PROPR_RUNNER_SESSION_URL?.trim()
    || environment.PROPR_INTERNAL_API_URL?.trim()
    || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
}

/**
 * Starts accepting dial-out runner sessions on `server`, and makes the hub the
 * one a worker in this process (all-in-one) reaches runners through.
 */
export function startRunnerSessions(options: {
  server: HttpServer;
  database: Knex;
  redis: Redis;
  port: number;
  environment?: NodeJS.ProcessEnv;
}): { hub: RunnerSessionHub; close(): Promise<void> } {
  const environment = options.environment ?? process.env;
  const service = new RemoteRunnerService({ database: options.database, environment });
  const hub = new RunnerSessionHub({
    hostKey: async () => opensshPrivateKey(await loadRunnerHostPrivateKey(options.database, environment)),
    authenticate: attempt => service.authenticateConnection(attempt),
    onConnected: async runnerId => { await service.recordConnected(runnerId); },
    onDisconnected: runnerId => service.recordDisconnected(runnerId),
    fenceHolders: runnerId => fenceAgentRunnerHolders(runnerId),
    directory: createRedisRunnerSessionDirectory(options.redis),
    fences: createRedisRunnerFenceSchedule(options.redis),
    advertiseUrl: runnerSessionAdvertiseUrl(environment, options.port),
  });
  setProcessRunnerSessionHub(hub);
  const sockets = attachRunnerSockets(options.server, { hub, environment });
  return {
    hub,
    async close() {
      sockets.close();
      await hub.close();
      setProcessRunnerSessionHub(undefined);
    },
  };
}
