import type { Request, Response } from 'express';
import type { ReleaseChecker, ReleaseCheckStatus } from '../services/proprUpdate/releaseChecker.js';
import { FlyUpdateError, type FlySelfUpdate, type FlyUpdateStatus } from '../services/proprUpdate/flySelfUpdate.js';

/**
 * Settings → About & updates (#4118): the running and latest ProPR version
 * for administrators, and on Fly the one-click update, its token and rollback.
 */

export interface ProprUpdateRouteDeps {
  releases: ReleaseChecker;
  fly: FlySelfUpdate;
}

export interface ProprUpdateStatusResponse extends ReleaseCheckStatus {
  fly: FlyUpdateStatus;
}

function sendError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof FlyUpdateError) {
    res.status(error.httpStatus).json({ error: error.message, code: error.code, ...error.details });
    return;
  }
  res.status(500).json({ error: fallback, code: 'UPDATE_FAILED' });
}

export function createProprUpdateRoutes(deps: ProprUpdateRouteDeps) {
  const describe = (status: ReleaseCheckStatus): ProprUpdateStatusResponse => ({ ...status, fly: deps.fly.status() });

  async function getStatus(_req: Request, res: Response): Promise<void> {
    try {
      res.json(describe(deps.releases.status()));
    } catch (error) {
      sendError(res, error, 'Update status is unavailable');
    }
  }

  async function checkNow(_req: Request, res: Response): Promise<void> {
    try {
      res.json(describe(await deps.releases.refresh()));
    } catch (error) {
      sendError(res, error, 'The release check failed');
    }
  }

  async function putFlyToken(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.token !== 'string' || Object.keys(body).some(key => key !== 'token')) {
      res.status(400).json({ error: 'Body must be { token: string }', code: 'INVALID_INPUT' });
      return;
    }
    try {
      await deps.fly.saveToken(body.token);
      res.json(describe(deps.releases.status()));
    } catch (error) {
      sendError(res, error, 'The Fly token could not be saved');
    }
  }

  async function deleteFlyToken(_req: Request, res: Response): Promise<void> {
    try {
      deps.fly.removeToken();
      res.json(describe(deps.releases.status()));
    } catch (error) {
      sendError(res, error, 'The Fly token could not be removed');
    }
  }

  async function startFlyUpdate(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(body).filter(key => key !== 'version' && key !== 'confirmRunningWork');
    if (unknown.length > 0
      || (body.version !== undefined && typeof body.version !== 'string')
      || (body.confirmRunningWork !== undefined && typeof body.confirmRunningWork !== 'boolean')) {
      res.status(400).json({ error: 'Body must be { version?: string, confirmRunningWork?: boolean }', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const record = await deps.fly.start({ version: body.version as string | undefined, confirmRunningWork: body.confirmRunningWork === true });
      res.status(202).json({ update: record, pinNote: deps.fly.status().pinNote });
    } catch (error) {
      sendError(res, error, 'The update could not be started');
    }
  }

  async function rollbackFlyUpdate(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => key !== 'confirmRunningWork')
      || (body.confirmRunningWork !== undefined && typeof body.confirmRunningWork !== 'boolean')) {
      res.status(400).json({ error: 'Body must be { confirmRunningWork?: boolean }', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const record = await deps.fly.rollback({ confirmRunningWork: body.confirmRunningWork === true });
      res.status(202).json({ update: record, pinNote: deps.fly.status().pinNote });
    } catch (error) {
      sendError(res, error, 'The rollback could not be started');
    }
  }

  return { getStatus, checkNow, putFlyToken, deleteFlyToken, startFlyUpdate, rollbackFlyUpdate };
}
