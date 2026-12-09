import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createFlyMachineUpdateClient } from '@propr/shared';
import {
  RESTARTING_ANSWER,
  ROLLBACK_GUARD_ENV,
  createRollbackGuard,
  exceedsFlyReplayBody,
  isRollbackGuardPath,
  readFlyTokenSecret,
  type RollbackGuard,
  type RollbackGuardAnswer,
  type RollbackGuardConfig,
} from './rollbackGuard.js';

/**
 * The rollback guard's HTTP server and process entry (#4118); its decisions
 * live in rollbackGuard.ts. Like it, only `@propr/shared` and Node built-ins
 * are imported.
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, fly-force-instance-id',
  'Access-Control-Max-Age': '600',
};

/** Headers that describe one connection, not the request: never forwarded. */
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade'];

function withoutHopByHop(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const kept: IncomingHttpHeaders = { ...headers };
  for (const name of HOP_BY_HOP) delete kept[name];
  return kept;
}

function sendAnswer(res: ServerResponse, answer: RollbackGuardAnswer, extra: Record<string, string> = {}): void {
  if (answer.html !== undefined) {
    // The standalone rollback page: inline only, never framed.
    res.writeHead(answer.status, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
      ...answer.headers,
    });
    res.end(answer.html);
    return;
  }
  res.writeHead(answer.status, { ...extra, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...answer.headers });
  res.end(JSON.stringify(answer.body));
}

/** A browser loading a page (not a script's request, an asset or an API call): what the rollback page may answer. */
export function isTopLevelNavigation(headers: IncomingHttpHeaders): boolean {
  const mode = headers['sec-fetch-mode'];
  if (typeof mode === 'string') return mode === 'navigate' && (headers['sec-fetch-dest'] === undefined || headers['sec-fetch-dest'] === 'document');
  const accept = headers.accept;
  return typeof accept === 'string' && accept.includes('text/html');
}

/** Forwards a request the proxy cannot replay to the instance over the private network; 503 when it is unreachable. */
function forwardToInstance(req: IncomingMessage, res: ServerResponse, upstream: { host: string; port: number }): void {
  const outgoing = request({
    host: upstream.host,
    port: upstream.port,
    method: req.method,
    path: req.url,
    headers: withoutHopByHop(req.headers),
  }, answer => {
    res.writeHead(answer.statusCode ?? 502, withoutHopByHop(answer.headers));
    answer.pipe(res);
  });
  outgoing.setTimeout(120_000, () => outgoing.destroy(new Error('the instance did not answer')));
  outgoing.on('error', () => {
    if (res.headersSent) res.destroy();
    else sendAnswer(res, RESTARTING_ANSWER);
  });
  req.pipe(outgoing);
}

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

/**
 * Serves the guard on its port and runs the watch until it is done. Requests
 * for the instance are replayed to it by the Fly proxy; one whose body the
 * proxy cannot replay is forwarded to `upstream` (the instance) directly.
 */
export function serveRollbackGuard(guard: RollbackGuard, options: {
  port: number;
  host?: string;
  upstream?: { host: string; port: number };
  watchIntervalMs?: number;
  exit: () => void;
}): Server {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0];
      if (!isRollbackGuardPath(path)) {
        // The instance's own CORS, content and limits apply: the guard does not answer for it.
        if (options.upstream && exceedsFlyReplayBody(req.headers)) {
          forwardToInstance(req, res, options.upstream);
          return;
        }
        sendAnswer(res, await guard.handle({ method: req.method ?? 'GET', path, body: null, navigation: isTopLevelNavigation(req.headers) }));
        return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS).end();
        return;
      }
      const body = req.method === 'POST' ? await readBody(req) : null;
      sendAnswer(res, await guard.handle({ method: req.method ?? 'GET', path, body }), CORS_HEADERS);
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

/** The guard process: configuration and the token (a Fly secret, by name) from the environment. */
export function runRollbackGuardFromEnv(env: NodeJS.ProcessEnv = process.env): Server {
  const raw = env[ROLLBACK_GUARD_ENV];
  if (!raw) throw new Error(`${ROLLBACK_GUARD_ENV} is not set`);
  const config = JSON.parse(raw) as RollbackGuardConfig;
  if (!config.tokenSecret) throw new Error(`${ROLLBACK_GUARD_ENV} names no Fly secret for the token`);
  const token = readFlyTokenSecret(env, config.tokenSecret);
  const client = createFlyMachineUpdateClient({ app: config.app, machineId: config.machineId, token, baseUrl: 'http://_api.internal:4280' });
  const instanceUrl = `http://${config.machineId}.vm.${config.app}.internal:${config.port}/health`;
  const guard = createRollbackGuard({
    config,
    client,
    token: { secretName: config.tokenSecret },
    instanceVersion: async () => {
      const response = await fetch(instanceUrl, { signal: AbortSignal.timeout(4_000) });
      if (!response.ok) return null;
      const body = await response.json().catch(() => ({})) as { version?: unknown };
      return typeof body.version === 'string' ? body.version : null;
    },
    instanceHealthy: async () => {
      const response = await fetch(instanceUrl, { signal: AbortSignal.timeout(4_000) });
      await response.body?.cancel().catch(() => undefined);
      return response.ok;
    },
    // Any answer counts: a page load waits for this, so it gives up after a few seconds.
    instanceReachable: async () => {
      const response = await fetch(instanceUrl, { signal: AbortSignal.timeout(2_500) });
      await response.body?.cancel().catch(() => undefined);
      return true;
    },
  });
  console.log(config.watch
    ? `[update-guard] watching the rollback of Machine ${config.machineId} from ${config.toImage} to ${config.fromImage} until ${new Date(config.deadlineAt).toISOString()}`
    : `[update-guard] guarding the update of Machine ${config.machineId} to ${config.toImage}; rollback to ${config.fromImage} until ${new Date(config.deadlineAt).toISOString()}`);
  return serveRollbackGuard(guard, {
    port: config.port,
    upstream: { host: `${config.machineId}.vm.${config.app}.internal`, port: config.port },
    exit: () => process.exit(0),
  });
}
