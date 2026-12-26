import type { Request, Response } from 'express';
import { db } from '@propr/core';
import { CONTROLLER_PATH, controllerInput } from '../services/repositoryImageBuildSchemas.js';
import { readArtifactTrust } from '../services/repositoryImageArtifactReceipt.js';
import { proveQueuedImageSource } from '../services/repositoryImageBuildSourceProof.js';
import { applyControllerCommand } from '../services/repositoryImageBuildQueue.js';
import { ImageSourceError } from '../services/repositoryImageSource.js';
import { isDemoMode } from '../demoMode.js';

/** Mounted on this one exact path only. The signed request is its sole credential;
 * neither browser sessions, general bearer tokens, nor MCP grants authenticate it. */
export function createRepositoryImageControllerHandler({ database = db, loadTrust = readArtifactTrust, demo = isDemoMode, now = Date.now, proveSource = proveQueuedImageSource } = {}) {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST' || req.originalUrl !== CONTROLLER_PATH) { res.status(403).json({ error: 'Invalid controller endpoint.' }); return; }
    if (demo()) { res.status(403).json({ error: 'Controller access is disabled in demo mode.' }); return; }
    try {
      if (!req.is('application/json')) { res.status(400).json({ error: 'Expected a JSON controller command.' }); return; }
      const parsed = controllerInput.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid controller command.' }); return; }
      res.json(await applyControllerCommand(database, parsed.data, { loadTrust, clock: now, proveSource }));
    } catch (e) {
      res.status(e instanceof ImageSourceError ? e.status : 503)
        .json({ error: e instanceof ImageSourceError ? e.message : 'Controller request unavailable.' });
    }
  };
}
