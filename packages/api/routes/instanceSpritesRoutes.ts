import { spriteCredentialRoute, type SpriteTokenDeps } from './instanceSpriteCredential.js';
import type { Request, Response } from 'express';
import type { RedisClientType } from 'redis';
import { resolveWorkerConcurrency, spriteCapacityConfig, spritePoolKey, spriteTaskPoolSizeKey } from '@propr/shared';
import { createInstanceSprites, type InstanceSpritesDeps } from '../services/instanceSprites.js';
import { readSpritePoolStatus } from '../services/spritePoolStatus.js';
import { createRedisSpriteRemovalFence, type SpriteRemovalFence, type SpriteRemovalRedis } from '../services/spriteRemovalFence.js';

/**
 * Settings → Maintenance → Agent runtime: list and remove the Sprites this
 * instance created. Removing them is the step before deleting the Fly app,
 * since Sprites belong to the Sprites organization and outlive the app.
 *
 * The removal names the count the admin confirmed; if the list changed since,
 * nothing is deleted and the new count is returned. A Sprite that is running
 * an agent or being provisioned blocks removal, and so does failing to read
 * that activity: an unknown busy count never authorizes deletion.
 *
 * The busy count is only a snapshot. Before deleting, the removal reserves the
 * Sprites in the pool's inventory in one atomic step that also refuses a busy
 * Sprite, so an idle Sprite cannot be handed to an agent run while it is deleted
 * (services/spriteRemovalFence.ts).
 */

class ActivityUnavailableError extends Error {}

function sendFailure(res: Response, error: unknown, listMessage: string): void {
  if (error instanceof ActivityUnavailableError) {
    res.status(503).json({ error: 'Could not check whether an agent run is using a Sprite; try again', code: 'SPRITES_ACTIVITY_UNAVAILABLE' });
    return;
  }
  res.status(502).json({ error: listMessage, code: 'SPRITES_UNAVAILABLE' });
}

function sendBusy(res: Response, busy: number): void {
  res.status(409).json({ error: 'An agent run is using a Sprite; wait for it to finish, then try again', code: 'SPRITES_BUSY', busy });
}

const LIST_FAILED = 'Could not list Sprites with the configured Sprites token';

export interface InstanceSpritesRouteDeps extends InstanceSpritesDeps, SpriteTokenDeps {
  versions?: Pick<typeof import('@propr/core'), 'loadSpriteVersion' | 'saveSpriteVersion'>;
  /** Busy pool Sprites (in use or provisioning); defaults to the worker's Redis inventory. */
  readBusy?: () => Promise<number>;
  redis: InstanceSpritesDeps['redis'] & { set(key: string, value: string): Promise<unknown> };
  /** Takes the Sprites out of the pool while they are deleted; defaults to the worker's Redis inventory. */
  fence?: SpriteRemovalFence;
}

export interface InstanceSpritesResponse {
  configured: boolean;
  tokenSource?: 'settings' | 'environment' | 'none';
  fallbackChanged?: 'changed' | 'removed';
  prefix: string | null;
  count: number;
  busy: number;
  version?: 1 | 2;
  versionUnavailable?: true;
  capacity?: { poolSize: number; maxPoolSize: number; workerConcurrency: number };
  sprites: Array<{ name: string; status: string | null; createdAt: string | null }>;
}

export function createInstanceSpritesRoutes(deps: InstanceSpritesRouteDeps) {
  const sprites = createInstanceSprites(deps);
  const env = deps.env ?? process.env;
  const poolSizeKey = spriteTaskPoolSizeKey(spritePoolKey(env.PROPR_INSTANCE_ID));
  const readBusy = deps.readBusy ?? (async () => {
    const status = await readSpritePoolStatus(deps.redis as unknown as Pick<RedisClientType, 'eval'>);
    return status ? status.inUse + status.provisioning : 0;
  });
  const fence = deps.fence ?? createRedisSpriteRemovalFence(deps.redis as unknown as SpriteRemovalRedis, deps.env);

  async function describe(credential: Awaited<ReturnType<typeof sprites.current>>): Promise<InstanceSpritesResponse> {
    const listed = await sprites.list(credential.token);
    if (!listed) return {
      ...(deps.credentials && { tokenSource: credential.source }),
      ...(credential.fallbackChanged && { fallbackChanged: credential.fallbackChanged }),
      configured: false, prefix: null, count: 0, busy: 0, sprites: [],
    };
    let busy = 0;
    if (listed.sprites.length) {
      try { busy = await readBusy(); }
      catch { throw new ActivityUnavailableError(); }
      if (!Number.isSafeInteger(busy) || busy < 0) throw new ActivityUnavailableError();
    }
    return { ...(deps.credentials && { tokenSource: credential.source }), configured: true, prefix: listed.prefix ?? null, count: listed.sprites.length, busy, sprites: listed.sprites };
  }

  async function capacity(poolSize?: number): Promise<NonNullable<InstanceSpritesResponse['capacity']>> {
    const defaults = spriteCapacityConfig(env);
    const configured = poolSize ?? Number(await deps.redis.get(poolSizeKey));
    const maxPoolSize = defaults.tokenCap - 1;
    const settings = env.CONFIG_REPO ? await (await import('@propr/core')).loadSettings() : undefined;
    return {
      poolSize: Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, maxPoolSize) : defaults.poolSize,
      maxPoolSize,
      workerConcurrency: resolveWorkerConcurrency(settings?.worker_concurrency, env),
    };
  }

  async function getSprites(_req: Request, res: Response): Promise<void> {
    try {
      const current = await describe(await sprites.current());
      if (!current.configured) { res.json(current); return; }
      // A broken version setting must not hide verified inventory or imply a default.
      try {
        current.version = await (deps.versions ?? await import('@propr/core')).loadSpriteVersion();
      } catch {
        current.versionUnavailable = true;
      }
      try {
        current.capacity = await capacity();
      } catch {
        res.status(503).json({ error: 'Could not read the Sprite runtime settings. Try again.', code: 'SPRITES_SETTINGS_UNAVAILABLE' });
        return;
      }
      res.json(current);
    } catch (error) {
      sendFailure(res, error, LIST_FAILED);
    }
  }

  async function updateVersion(req: Request, res: Response): Promise<void> {
    let configured: boolean;
    try { configured = Boolean((await sprites.current()).token); }
    catch { res.status(503).json({ error: 'Could not read the Sprites token.' }); return; }
    if (!configured) {
      res.status(409).json({ error: 'No Sprites token is configured on this instance', code: 'SPRITES_NOT_CONFIGURED' });
      return;
    }
    const body = req.body as Record<string, unknown> | null;
    const version = body?.version;
    if (!body || Array.isArray(body) || Object.keys(body).length !== 1 || (version !== 1 && version !== 2)) {
      res.status(400).json({ error: 'Choose Sprites 1 or 2.', code: 'INVALID_INPUT' });
      return;
    }
    try {
      const store = deps.versions ?? await import('@propr/core');
      if (!await store.saveSpriteVersion(version)) throw new Error('Save failed');
      res.json({ version });
    } catch {
      res.status(503).json({ error: 'Could not save the Sprites version. Try again.', code: 'SPRITES_SETTINGS_UNAVAILABLE' });
    }
  }

  async function updateCapacity(req: Request, res: Response): Promise<void> {
    let configured: boolean;
    try { configured = Boolean((await sprites.current()).token); }
    catch { res.status(503).json({ error: 'Could not read the Sprites token.' }); return; }
    if (!configured) {
      res.status(409).json({ error: 'No Sprites token is configured on this instance', code: 'SPRITES_NOT_CONFIGURED' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const poolSize = Number.isSafeInteger(body.poolSize) ? body.poolSize as number : 0;
    try {
      const updated = await capacity(poolSize);
      if (Object.keys(body).length !== 1 || poolSize < 1 || poolSize > updated.maxPoolSize) {
        res.status(400).json({ error: `Enter a task pool size from 1 to ${updated.maxPoolSize} to keep one Sprite available for logins.`, code: 'INVALID_INPUT' });
        return;
      }
      await deps.redis.set(poolSizeKey, String(poolSize));
      res.json(updated);
    } catch {
      res.status(503).json({ error: 'Could not save the Sprite pool size. Try again.', code: 'SPRITES_CAPACITY_UNAVAILABLE' });
    }
  }

  /** Reserves the Sprites against allocation, deletes them, then releases the reservation. */
  async function removeReserved(res: Response, names: string[], token: string | undefined): Promise<void> {
    let reservation: Awaited<ReturnType<SpriteRemovalFence['reserve']>>;
    try { reservation = await fence.reserve(names); }
    catch {
      sendFailure(res, new ActivityUnavailableError(), LIST_FAILED);
      return;
    }
    if (!('token' in reservation)) {
      sendBusy(res, reservation.busy);
      return;
    }
    let result: { deleted: string[]; failed: string[] } | undefined;
    try { result = await sprites.remove(names, token); }
    catch { result = undefined; }
    // Best effort: an unreleased reservation expires and the pool's sweep reconciles the Sprites.
    await fence.release(reservation, result?.deleted ?? [], result?.failed ?? names).catch(() => undefined);
    if (!result) {
      res.status(502).json({ error: 'Could not delete Sprites with the configured Sprites token', code: 'SPRITES_UNAVAILABLE' });
      return;
    }
    res.status(result.failed.length ? 502 : 200).json({
      deleted: result.deleted.length,
      failed: result.failed,
      ...(result.failed.length ? { error: `Could not delete ${result.failed.length} Sprite${result.failed.length === 1 ? '' : 's'}`, code: 'PARTIAL_FAILURE' } : {}),
    });
  }

  async function removeSprites(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => key !== 'count') || !Number.isSafeInteger(body.count) || (body.count as number) < 1) {
      res.status(400).json({ error: 'Body must be { count: number }, the number of Sprites you confirmed', code: 'INVALID_INPUT' });
      return;
    }
    let current: InstanceSpritesResponse;
    let token: string | undefined;
    try { const credential = await sprites.current(); token = credential.token; current = await describe(credential); }
    catch (error) {
      sendFailure(res, error, LIST_FAILED);
      return;
    }
    if (!current.configured) {
      res.status(409).json({ error: 'No Sprites token is configured on this instance', code: 'SPRITES_NOT_CONFIGURED' });
      return;
    }
    if (current.count !== body.count) {
      res.status(409).json({ error: `This instance now has ${current.count} Sprite${current.count === 1 ? '' : 's'}; confirm again`, code: 'COUNT_CHANGED', count: current.count });
      return;
    }
    if (current.busy > 0) {
      sendBusy(res, current.busy);
      return;
    }
    await removeReserved(res, current.sprites.map(sprite => sprite.name), token);
  }

  return { getSprites, removeSprites, updateCapacity, updateVersion, updateToken: spriteCredentialRoute(deps) };
}
