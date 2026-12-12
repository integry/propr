import { randomBytes } from 'node:crypto';
import type { RollbackGuardHandle } from './rollbackGuard.js';
import type { FlyUpdateRecord } from './updateStore.js';

/** The image switch an update makes. */
export interface FlyUpdatePlan {
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string;
}

export interface PrepareFlyUpdateInput {
  /** A stable release (`X.Y.Z`) or a development build (`dev-<full sha>`); the latest of `channel` when absent. */
  version?: string;
  /** `stable` (the default) or `dev`: the latest nightly build of main (#4119). */
  channel?: 'stable' | 'dev';
  /** The administrator confirmed installing an unreleased development build. */
  confirmDevelopment?: boolean;
}

export interface PreparedFlyUpdate {
  /** Names the update for `start` (and `cancel`). */
  operationId: string;
  plan: FlyUpdatePlan;
  /** Where the page rolls back if the new image never comes up; null when the instance has no HTTP service. */
  guard: RollbackGuardHandle | null;
  /** When the prepared update lapses unless started (its guard is then removed). */
  expiresAt: string;
}

export interface StartFlyUpdateInput {
  operationId: string;
}

export interface StartedFlyUpdate {
  record: FlyUpdateRecord;
  /** The guard `prepare` returned; null when the instance has no HTTP service. */
  guard: RollbackGuardHandle | null;
}

/** The image switch a rollback makes: back to the image the last update replaced. */
export interface FlyRollbackPlan {
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
}

export interface PrepareFlyRollbackInput {
  /** Restore the database copy taken before the update (confirmed by the administrator). */
  restoreDatabase?: boolean;
}

/**
 * A rollback checked and watched but not started. The page keeps `guard`
 * before it asks for the switch: Fly stops the instance as it accepts it, so
 * the answer may never arrive, and the image rolled back to may predate every
 * endpoint the page could ask it.
 */
export interface PreparedFlyRollback {
  /** Names the rollback for `rollback` (and `cancel`). */
  operationId: string;
  plan: FlyRollbackPlan;
  /** The guard Machine that watches the rollback; null when none could start. */
  guard: RollbackGuardHandle | null;
  /** When the prepared rollback lapses unless started (its guard is then removed). */
  expiresAt: string;
}

export interface RollbackFlyUpdateInput {
  /** The rollback `prepareRollback` checked and started the watching guard for; prepared and started at once when omitted. */
  operationId?: string;
  /** Restore the database copy taken before the update, when the image rolled back to needs it (discards later changes). */
  restoreDatabase?: boolean;
}

/** A rollback the instance started, and the guard that watches it for the page (null when none could start). */
export interface StartedFlyRollback {
  record: FlyUpdateRecord;
  guard: RollbackGuardHandle | null;
}

/** A started rollback guard Machine, and how to remove it. */
export interface PreparedGuard {
  handle: RollbackGuardHandle;
  destroy(): Promise<void>;
}

/** An update (or rollback) checked and given its guard, until it switches the Machine. */
export interface PreparedOperation<P = FlyUpdatePlan> {
  id: string;
  plan: P;
  guard: PreparedGuard | null;
  expiresAt: number;
  /** A `start` for it is running: only that start may drop it, or its guard. */
  starting: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * The updates prepared and not started yet (#4118), each with the guard the
 * page already holds the key to. One that is not started in time is dropped
 * with its guard, unless a start for it is running: that start decides.
 */
export function createPreparedUpdates<P = FlyUpdatePlan>(options: { ttlMs: number; now: () => number }) {
  const prepared = new Map<string, PreparedOperation<P>>();

  /** Forgets a prepared update; its guard is removed unless the Machine may have switched (`keepGuard`). */
  const settle = async (operation: PreparedOperation<P>, keepGuard: boolean): Promise<void> => {
    if (prepared.get(operation.id) !== operation) return;
    prepared.delete(operation.id);
    if (operation.timer) clearTimeout(operation.timer);
    if (!keepGuard) await operation.guard?.destroy().catch(() => undefined);
  };

  const open = (plan: P, guard: PreparedGuard | null): PreparedOperation<P> => {
    const operation: PreparedOperation<P> = {
      id: randomBytes(18).toString('base64url'), plan, guard, expiresAt: options.now() + options.ttlMs, starting: false, timer: null,
    };
    operation.timer = setTimeout(() => { if (!operation.starting) void settle(operation, false); }, options.ttlMs);
    operation.timer.unref?.();
    prepared.set(operation.id, operation);
    return operation;
  };

  return { open, settle, get: (id: string) => prepared.get(id) };
}
