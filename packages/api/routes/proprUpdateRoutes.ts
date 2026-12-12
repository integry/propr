import type { Request, Response } from 'express';
import type { ReleaseChecker, ReleaseCheckStatus } from '../services/proprUpdate/releaseChecker.js';
import { FLY_UPDATE_PIN_NOTE, proprBuildInfo, type ProprBuildInfo } from '@propr/shared';
import type { DevChannelChecker, DevChannelStatus } from '../services/proprUpdate/devChannel.js';
import { FlyUpdateError, type FlySelfUpdate, type FlyUpdateStatus } from '../services/proprUpdate/flySelfUpdate.js';
import type { UpdateRunningWork } from '../services/proprUpdate/runningWork.js';

/**
 * Settings → About & updates (#4118): the running and latest ProPR version
 * for administrators, and on Fly the one-click update, its token and rollback.
 * The status carries what the restart would interrupt, from the idle
 * detector, for the page to warn about before the update starts.
 */

export interface ProprUpdateRouteDeps {
  releases: ReleaseChecker;
  /** The development channel (#4119); absent, the status reports none. */
  devChannel?: Pick<DevChannelChecker, 'status' | 'refresh'>;
  fly: FlySelfUpdate;
  /** What this process was built from (stubbed in tests). */
  build?: ProprBuildInfo;
  /** What a restart would interrupt now, from the idle detector's status; null when unknown. */
  runningWork?: () => Promise<UpdateRunningWork | null>;
}

export interface ProprUpdateStatusResponse extends ReleaseCheckStatus {
  /** The running build: its channel, commit and build date (`dev @ abc1234 (2026-12-09)`). */
  build: Pick<ProprBuildInfo, 'channel' | 'packageVersion' | 'sha' | 'builtAt' | 'label'>;
  /** The development channel: the latest nightly build and the moves git ancestry allows; null when not offered. */
  dev: DevChannelStatus | null;
  fly: FlyUpdateStatus;
  runningWork: UpdateRunningWork | null;
}

/**
 * The documented `FlyUpdateError` details (`blockers`, `action`, `reason`),
 * copied field by field; anything else in `details` is dropped. Error text is
 * sent as plain text in a JSON body (never HTML-escaped: the UI renders it as
 * text, so escaping it here showed `&lt;` and `&amp;` in Settings), with an
 * explicit `application/json` type and `nosniff`, so a browser never reads it
 * as markup.
 */
function errorDetails(details: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  if (typeof details.action === 'string') safe.action = details.action;
  if (typeof details.reason === 'string') safe.reason = details.reason;
  if (details.blockers === null) safe.blockers = null;
  else if (Array.isArray(details.blockers)) {
    safe.blockers = details.blockers.map((entry: unknown) => {
      const blocker = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      const out: Record<string, string> = {};
      if (typeof blocker.signal === 'string') out.signal = blocker.signal;
      out.detail = typeof blocker.detail === 'string' ? blocker.detail : '';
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
    sendErrorJson(res, error.httpStatus, { ...errorDetails(error.details), error: error.message, code: error.code });
    return;
  }
  sendErrorJson(res, 500, { error: fallback, code: 'UPDATE_FAILED' });
}

export function createProprUpdateRoutes(deps: ProprUpdateRouteDeps) {
  const buildInfo = deps.build ?? proprBuildInfo();
  const build = { channel: buildInfo.channel, packageVersion: buildInfo.packageVersion, sha: buildInfo.sha, builtAt: buildInfo.builtAt, label: buildInfo.label };
  const describe = async (status: ReleaseCheckStatus, dev: DevChannelStatus | null = deps.devChannel?.status() ?? null): Promise<ProprUpdateStatusResponse> => {
    const [fly, runningWork] = await Promise.all([deps.fly.status(), deps.runningWork ? deps.runningWork().catch(() => null) : Promise.resolve(null)]);
    // On a dev build the semver check offers no release: the latest one is offered when it contains the running commit.
    const updateAvailable = status.updateAvailable || Boolean(buildInfo.channel === 'dev' && status.latest && dev?.stableMove?.allowed && dev.stableMove.target === status.latest.version);
    return { ...status, updateAvailable, build, dev, fly, runningWork };
  };

  async function getStatus(_req: Request, res: Response): Promise<void> {
    try {
      res.json(await describe(deps.releases.status()));
    } catch (error) {
      sendError(res, error, 'Update status is unavailable');
    }
  }

  async function checkNow(_req: Request, res: Response): Promise<void> {
    try {
      const [status, dev] = await Promise.all([deps.releases.refresh(), deps.devChannel ? deps.devChannel.refresh() : Promise.resolve(null)]);
      res.json(await describe(status, dev));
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
    if (Object.keys(body).some(key => key !== 'version' && key !== 'channel' && key !== 'confirmDevelopment')
      || (body.version !== undefined && typeof body.version !== 'string')
      || (body.channel !== undefined && body.channel !== 'stable' && body.channel !== 'dev')
      || (body.confirmDevelopment !== undefined && typeof body.confirmDevelopment !== 'boolean')) {
      res.status(400).json({ error: "Body must be { version?: string, channel?: 'stable' | 'dev', confirmDevelopment?: boolean }", code: 'INVALID_INPUT' });
      return;
    }
    try {
      const prepared = await deps.fly.prepare({
        version: body.version as string | undefined,
        channel: body.channel as 'stable' | 'dev' | undefined,
        confirmDevelopment: body.confirmDevelopment === true,
      });
      res.json({ ...prepared, pinNote: FLY_UPDATE_PIN_NOTE });
    } catch (error) {
      sendError(res, error, 'The update could not be prepared');
    }
  }

  async function startFlyUpdate(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => key !== 'operationId') || typeof body.operationId !== 'string' || !body.operationId) {
      res.status(400).json({ error: 'Body must be { operationId: string } (prepare the update first)', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const started = await deps.fly.start({ operationId: body.operationId });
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
    if (Object.keys(body).some(key => key !== 'operationId' && key !== 'restoreDatabase')
      || (body.operationId !== undefined && (typeof body.operationId !== 'string' || !body.operationId))
      || (body.restoreDatabase !== undefined && typeof body.restoreDatabase !== 'boolean')) {
      res.status(400).json({ error: 'Body must be { operationId?: string, restoreDatabase?: boolean }', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const started = await deps.fly.rollback({
        operationId: body.operationId as string | undefined, restoreDatabase: body.restoreDatabase === true,
      });
      // The guard tells the page how the rollback ended: the image rolled back to may not be able to.
      res.status(202).json({ update: started.record, guard: started.guard, pinNote: FLY_UPDATE_PIN_NOTE });
    } catch (error) {
      sendError(res, error, 'The rollback could not be started');
    }
  }

  return {
    getStatus, checkNow, putFlyToken, deleteFlyToken, prepareFlyUpdate, startFlyUpdate, cancelFlyUpdate, prepareFlyRollback, rollbackFlyUpdate,
  };
}
