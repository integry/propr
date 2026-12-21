import type { Request, Response } from 'express';
import { CATALOG_BYTE_LIMIT, catalogCanAdvance, catalogDigest, isCatalogRevision, ModelCatalogConflict, parseCatalogManifest, persistModelCatalog, refreshInstalledCatalog, type InstalledModelCatalog } from '@propr/core';
import { CATALOG_MANIFEST_BYTE_LIMIT, type ModelCatalogManifest } from '@propr/shared';

const origin = 'https://catalog.propr.dev/models/v1/';
async function fetchBytes(path: string, max: number, transport: typeof fetch): Promise<Uint8Array> {
  const response = await transport(origin + path, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8_000) });
  if (!response.ok || response.redirected || !response.body || Number(response.headers.get('content-length')) > max) {
    await response.body?.cancel(); throw new Error('Catalog unavailable');
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > max) { await reader.cancel(); throw new Error('Catalog too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}
const decode = (value: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(value);
export function createModelCatalogRoutes({
  load = () => refreshInstalledCatalog(true), persist = (manifest: ModelCatalogManifest, raw: string, previous: string) => persistModelCatalog(manifest, raw, undefined, previous), transport = fetch, now = Date.now,
} = {}) {
  let checked: Promise<ModelCatalogManifest | null> | undefined, expires = 0;
  function check(fresh = false): Promise<ModelCatalogManifest | null> {
    if (!checked || fresh || expires <= now()) {
      expires = now() + 10 * 60_000;
      checked = fetchBytes('manifest.json', CATALOG_MANIFEST_BYTE_LIMIT, transport).then(v => parseCatalogManifest(JSON.parse(decode(v)))).catch(() => { expires = now() + 30_000; return null; });
    }
    return checked;
  }
  function status(installed: InstalledModelCatalog, manifest: ModelCatalogManifest | null) {
    const same = manifest?.revision === installed.revision;
    const newer = manifest && !same && catalogCanAdvance(installed, manifest);
    return {
      installed: manifest && !installed.changedAt && manifest.revision === installed.revision ? { ...installed, changedAt: manifest.changedAt } : installed, available: newer ? { revision: manifest.revision, changedAt: manifest.changedAt } : null,
      check: same ? 'current' : newer ? 'available' : 'unavailable'
    };
  }
  return {
    getModelCatalog: async (_req: Request, res: Response): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      try { const [state, latest] = await Promise.all([load(), check()]); res.json(status(state, latest)); }
      catch { res.status(503).json({ error: 'Could not load the installed catalog.' }); }
    },
    applyModelCatalog: async (req: Request, res: Response): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      if (!req.body || Object.keys(req.body).length !== 1 || !isCatalogRevision(req.body.revision)) { res.status(400).json({ error: 'Expected one catalog revision.' }); return; }
      try {
        const [before, manifest] = await Promise.all([load(), check(true)]);
        if (!manifest) throw new Error('No current manifest');
        if (manifest.revision !== req.body.revision) throw new ModelCatalogConflict('The available catalog changed. Check again.');
        if (before.revision !== manifest.revision && !catalogCanAdvance(before, manifest)) throw new ModelCatalogConflict('The published catalog is not a verified successor. Check again after publication or update ProPR.');
        const bytes = await fetchBytes(`catalog-${manifest.revision}.json`, CATALOG_BYTE_LIMIT, transport);
        if (catalogDigest(bytes) !== manifest.revision) throw new Error('Invalid catalog digest');
        const installed = await persist(manifest, decode(bytes), before.revision);
        res.json(status(installed, manifest));
      } catch (error) {
        if (error instanceof ModelCatalogConflict) { res.status(409).json({ error: error.message }); return; }
        res.status(503).json({ error: 'The model catalog could not be verified and applied. Your installed catalog has not been replaced.' });
      }
    },
  };
}
