import type { Request, Response } from 'express';
import type { ReleaseChecker, ReleaseCheckStatus } from '../services/proprUpdate/releaseChecker.js';
import { FLY_UPDATE_PIN_NOTE } from '@propr/shared';
import { FlyUpdateError, type FlySelfUpdate, type FlyUpdateStatus } from '../services/proprUpdate/flySelfUpdate.js';
import { RestartHoldActiveError, type RestartGate } from '../services/proprUpdate/restartGate.js';

/**
 * Settings → About & updates (#4118): the running and latest ProPR version
 * for administrators, and on Fly the one-click update, its token and rollback.
 * `propr deploy fly --update` takes the same restart hold through
 * `/api/admin/updates/restart-hold` before it switches the Machine.
 */

export interface ProprUpdateRouteDeps {
  releases: ReleaseChecker;
  fly: FlySelfUpdate;
  gate: Pick<RestartGate, 'hold' | 'release'>;
}

export interface ProprUpdateStatusResponse extends ReleaseCheckStatus {
  fly: FlyUpdateStatus;
}

const HTML_META_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

/**
 * Error text can carry upstream exception messages (the Fly Machines API,
 * Docker Hub), so HTML meta-characters are escaped before they reach a
 * response and can never be read back as markup.
 */
export function escapeErrorText(value: string): string {
  return value.replace(/[&<>]/g, c => HTML_META_ENTITIES[c] ?? c);
}

function escapeDetails(value: unknown): unknown {
  if (typeof value === 'string') return escapeErrorText(value);
  if (Array.isArray(value)) return value.map(escapeDetails);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, escapeDetails(entry)]));
  }
  return value;
}

function sendErrorJson(res: Response, status: number, body: Record<string, unknown>): void {
  res.status(status).type('application/json').set('X-Content-Type-Options', 'nosniff').json(body);
}

function sendError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof FlyUpdateError) {
    const details = escapeDetails(error.details) as Record<string, unknown>;
    sendErrorJson(res, error.httpStatus, { ...details, error: escapeErrorText(error.message), code: error.code });
    return;
  }
  if (error instanceof RestartHoldActiveError) {
    sendErrorJson(res, 409, { error: escapeErrorText(error.message), code: 'RESTART_IN_PROGRESS' });
    return;
  }
  sendErrorJson(res, 500, { error: fallback, code: 'UPDATE_FAILED' });
}

export function createProprUpdateRoutes(deps: ProprUpdateRouteDeps) {
  const describe = async (status: ReleaseCheckStatus): Promise<ProprUpdateStatusResponse> => ({ ...status, fly: await deps.fly.status() });

  async function getStatus(_req: Request, res: Response): Promise<void> {
    try {
      res.json(await describe(deps.releases.status()));
    } catch (error) {
      sendError(res, error, 'Update status is unavailable');
    }
  }

  async function checkNow(_req: Request, res: Response): Promise<void> {
    try {
      res.json(await describe(await deps.releases.refresh()));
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
      res.json(await describe(deps.releases.status()));
    } catch (error) {
      sendError(res, error, 'The Fly token could not be saved');
    }
  }

  async function deleteFlyToken(_req: Request, res: Response): Promise<void> {
    try {
      deps.fly.removeToken();
      res.json(await describe(deps.releases.status()));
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
      const started = await deps.fly.start({ version: body.version as string | undefined, confirmRunningWork: body.confirmRunningWork === true });
      res.status(202).json({ update: started.record, guard: started.guard, pinNote: FLY_UPDATE_PIN_NOTE });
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
      res.status(202).json({ update: record, pinNote: FLY_UPDATE_PIN_NOTE });
    } catch (error) {
      sendError(res, error, 'The rollback could not be started');
    }
  }

  /**
   * For `propr deploy fly --update`: hold new work back and report what runs
   * now. The CLI switches the Machine right after; the restarted process
   * releases the hold, and so does the lease or `DELETE` (with the returned
   * `holdId`) when it does not. Refused while another hold is in place.
   */
  async function holdRestart(req: Request, res: Response): Promise<void> {
    if (Object.keys((req.body ?? {}) as Record<string, unknown>).length > 0) {
      res.status(400).json({ error: 'Body must be empty', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const hold = await deps.gate.hold();
      res.json({
        holdId: hold.id,
        held: hold.held,
        expiresAt: hold.expiresAt === null ? null : new Date(hold.expiresAt).toISOString(),
        blockers: hold.work.blockers,
        unreadable: hold.work.unreadable,
      });
    } catch (error) {
      sendError(res, error, 'New work could not be held back');
    }
  }

  /** Releases the hold `holdId` names; a later hold someone else took is left in place. */
  async function releaseRestartHold(req: Request, res: Response): Promise<void> {
    const holdId = req.query?.holdId;
    if (typeof holdId !== 'string' || !holdId) {
      res.status(400).json({ error: 'Query must name the hold: ?holdId=<id from POST>', code: 'INVALID_INPUT' });
      return;
    }
    try {
      await deps.gate.release(holdId);
      res.json({ held: false });
    } catch (error) {
      sendError(res, error, 'The restart hold could not be released');
    }
  }

  return { getStatus, checkNow, putFlyToken, deleteFlyToken, startFlyUpdate, rollbackFlyUpdate, holdRestart, releaseRestartHold };
}
