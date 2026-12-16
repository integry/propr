import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DotAgentQueue, DotCheckoutStore, loadMonitoredReposRaw, makeDotCheckoutTar } from '@propr/core';
import type { Request, RequestHandler, Response } from 'express';
import type { Knex } from 'knex';
import { authenticateDotWorker } from './dotWorker.js';

type CheckoutQueue = Pick<DotAgentQueue, 'checkoutPin'>;
type CheckoutStore = Pick<DotCheckoutStore, 'worktree'>;
interface CheckoutDependencies {
  authenticate: typeof authenticateDotWorker;
  monitored(repository: string): Promise<boolean>;
  queue: CheckoutQueue;
  store: CheckoutStore;
}
interface CheckoutRequest { bearer: string; id: string; repository: string; lease: string }
const DOWNLOAD_LIMIT_MS = 30_000;

function requestPin(req: Request): CheckoutRequest | null {
  const bearer = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '')?.[1];
  const repository = req.get('X-ProPR-Dot-Repository')?.toLowerCase();
  const lease = req.get('X-ProPR-Dot-Lease');
  const id = req.params.id;
  if (!bearer || !repository || repository.length > 255 || !/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/.test(repository) ||
      !lease || !/^[a-f0-9]{64}$/.test(lease) || typeof id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return null;
  return { bearer, repository, id, lease };
}

/** This binary side channel never sends broker tokens, local paths or content through MCP. */
export function createDotCheckoutHandler(db: Knex, deps: CheckoutDependencies = {
  authenticate: authenticateDotWorker,
  monitored: async repo => (await loadMonitoredReposRaw({ fresh: true }))
    .some(config => config.enabled && config.name.toLowerCase() === repo),
  queue: new DotAgentQueue(db),
  store: new DotCheckoutStore(),
}): RequestHandler {
  const active = new Set<string>();

  async function sendCheckout(request: CheckoutRequest, worker: string, res: Response): Promise<void> {
    const disconnect = new AbortController();
    const close = () => disconnect.abort();
    res.once('close', close);
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(DOWNLOAD_LIMIT_MS)]);
    const readPin = async () => await deps.monitored(request.repository)
      ? deps.queue.checkoutPin(request.repository, worker, request.id, request.lease) : null;
    try {
      const pin = await readPin();
      const worktree = pin && await deps.store.worktree(pin, signal);
      if (!pin || !worktree) { res.status(404).end(); return; }
      const tar = await makeDotCheckoutTar(worktree, pin.baseSha, signal);
      // Recheck the live lease, repository policy and HEAD after reading before writing any bytes.
      if (!(await readPin()) || !(await deps.store.worktree(pin, signal))) { res.status(404).end(); return; }
      signal.throwIfAborted();
      res.set({ 'Content-Type': 'application/x-tar', 'Content-Length': String(tar.size),
        'Content-Disposition': 'attachment; filename="checkout.tar"', 'X-ProPR-Dot-Commit': pin.baseSha });
      async function* checkedChunks() {
        let nextCheck = Date.now() + 500;
        for (const chunk of tar.chunks) {
          signal.throwIfAborted();
          if (Date.now() >= nextCheck) {
            if (!(await readPin())) throw new Error('Checkout no longer authorized');
            nextCheck = Date.now() + 500;
          }
          yield chunk;
        }
      }
      await pipeline(Readable.from(checkedChunks(), { objectMode: false }), res, { signal });
    } catch {
      // Do not surface repository contents, local worktree paths, or request credentials.
      if (!res.headersSent && !res.destroyed) res.status(404).end();
      else if (!res.destroyed) res.destroy();
    } finally { res.off('close', close); }
  }

  return async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    const request = requestPin(req);
    const worker = request && deps.authenticate(request.bearer);
    if (!request || !worker) { res.status(401).end(); return; }
    if (!worker.repositories.includes(request.repository)) { res.status(404).end(); return; }
    if (active.size >= 2 || active.has(request.id)) { res.set('Retry-After', '3').status(429).end(); return; }
    active.add(request.id);
    try { await sendCheckout(request, worker.id, res); }
    finally { active.delete(request.id); }
  };
}
