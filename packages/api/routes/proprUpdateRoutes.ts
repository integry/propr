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

/**
 * Error text can carry upstream exception messages (the Fly Machines API,
 * Docker Hub), so HTML meta-characters are escaped before they reach a
 * response and can never be read back as markup. The chained replacements
 * keep this a recognizable HTML sanitizer for static analysis (CodeQL).
 */
export function escapeErrorText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * The documented `FlyUpdateError` details (`blockers`, `action`, `reason`),
 * copied field by field with every string escaped. Anything else in
 * `details` is dropped rather than passed through unescaped.
 */
function escapeDetails(details: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  if (typeof details.action === 'string') safe.action = escapeErrorText(details.action);
  if (typeof details.reason === 'string') safe.reason = escapeErrorText(details.reason);
  if (details.blockers === null) safe.blockers = null;
  else if (Array.isArray(details.blockers)) {
    safe.blockers = details.blockers.map((entry: unknown) => {
      const blocker = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      const out: Record<string, string> = {};
      if (typeof blocker.signal === 'string') out.signal = escapeErrorText(blocker.signal);
      out.detail = escapeErrorText(typeof blocker.detail === 'string' ? blocker.detail : '');
      return out;
    });
  }
  return safe;
}

function sendErrorJson(res: Response, status: number, body: Record<string, unknown>): void {
  res.status(status).type('application/json').set('X-Content-Type-Options', 'nosniff').json(body);
}

function sendError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof FlyUpdateError) {
    const message = escapeErrorText(error.message);
    sendErrorJson(res, error.httpStatus, { ...escapeDetails(error.details), error: message, code: error.code });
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
      await deps.fly.removeToken();
      res.json(await describe(deps.releases.status()));
    } catch (error) {
      sendError(res, error, 'The Fly token could not be removed');
    }
  }

  /** Checks the update and starts its rollback guard; the page keeps the guard before it asks for the switch. */
  async function prepareFlyUpdate(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => key !== 'version') || (body.version !== undefined && typeof body.version !== 'string')) {
      res.status(400).json({ error: 'Body must be { version?: string }', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const prepared = await deps.fly.prepare({ version: body.version as string | undefined });
      res.json({ ...prepared, pinNote: FLY_UPDATE_PIN_NOTE });
    } catch (error) {
      sendError(res, error, 'The update could not be prepared');
    }
  }

  async function startFlyUpdate(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(body).filter(key => key !== 'operationId' && key !== 'confirmRunningWork');
    if (unknown.length > 0
      || typeof body.operationId !== 'string' || !body.operationId
      || (body.confirmRunningWork !== undefined && typeof body.confirmRunningWork !== 'boolean')) {
      res.status(400).json({ error: 'Body must be { operationId: string, confirmRunningWork?: boolean } (prepare the update first)', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const started = await deps.fly.start({ operationId: body.operationId, confirmRunningWork: body.confirmRunningWork === true });
      res.status(202).json({ update: started.record, guard: started.guard, pinNote: FLY_UPDATE_PIN_NOTE });
    } catch (error) {
      sendError(res, error, 'The update could not be started');
    }
  }

  /** Drops a prepared update that will not be started (the administrator cancelled a prompt), and its guard. */
  async function cancelFlyUpdate(req: Request, res: Response): Promise<void> {
    const operationId = req.query?.operationId;
    if (typeof operationId !== 'string' || !operationId) {
      res.status(400).json({ error: 'Query must name the update: ?operationId=<id from prepare>', code: 'INVALID_INPUT' });
      return;
    }
    try {
      await deps.fly.cancel(operationId);
      res.json({ prepared: false });
    } catch (error) {
      sendError(res, error, 'The prepared update could not be cancelled');
    }
  }

  /**
   * Checks a rollback and starts the guard that watches it; nothing restarts.
   * The page keeps the guard before it asks for the switch: the restart may
   * cut that answer off, and the image rolled back to may not say it is up.
   */
  async function prepareFlyRollback(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => key !== 'restoreDatabase') || (body.restoreDatabase !== undefined && typeof body.restoreDatabase !== 'boolean')) {
      res.status(400).json({ error: 'Body must be { restoreDatabase?: boolean }', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const prepared = await deps.fly.prepareRollback({ restoreDatabase: body.restoreDatabase === true });
      res.json({ ...prepared, pinNote: FLY_UPDATE_PIN_NOTE });
    } catch (error) {
      sendError(res, error, 'The rollback could not be prepared');
    }
  }

  async function rollbackFlyUpdate(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => key !== 'operationId' && key !== 'confirmRunningWork' && key !== 'restoreDatabase')
      || (body.operationId !== undefined && (typeof body.operationId !== 'string' || !body.operationId))
      || (body.confirmRunningWork !== undefined && typeof body.confirmRunningWork !== 'boolean')
      || (body.restoreDatabase !== undefined && typeof body.restoreDatabase !== 'boolean')) {
      res.status(400).json({ error: 'Body must be { operationId?: string, confirmRunningWork?: boolean, restoreDatabase?: boolean }', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const started = await deps.fly.rollback({
        operationId: body.operationId as string | undefined, confirmRunningWork: body.confirmRunningWork === true, restoreDatabase: body.restoreDatabase === true,
      });
      // The guard tells the page how the rollback ended: the image rolled back to may not be able to.
      res.status(202).json({ update: started.record, guard: started.guard, pinNote: FLY_UPDATE_PIN_NOTE });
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

  return {
    getStatus, checkNow, putFlyToken, deleteFlyToken, prepareFlyUpdate, startFlyUpdate, cancelFlyUpdate, prepareFlyRollback, rollbackFlyUpdate, holdRestart, releaseRestartHold,
  };
}
