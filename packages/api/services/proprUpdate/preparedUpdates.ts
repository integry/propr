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
  version?: string;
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
  confirmRunningWork?: boolean;
}

export interface StartedFlyUpdate {
  record: FlyUpdateRecord;
  /** The guard `prepare` returned; null when the instance has no HTTP service. */
  guard: RollbackGuardHandle | null;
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

/** An update `prepare` checked and started the guard for, until `start` switches the Machine. */
export interface PreparedOperation {
  id: string;
  plan: FlyUpdatePlan;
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
export function createPreparedUpdates(options: { ttlMs: number; now: () => number }) {
  const prepared = new Map<string, PreparedOperation>();

  /** Forgets a prepared update; its guard is removed unless the Machine may have switched (`keepGuard`). */
  const settle = async (operation: PreparedOperation, keepGuard: boolean): Promise<void> => {
    if (prepared.get(operation.id) !== operation) return;
    prepared.delete(operation.id);
    if (operation.timer) clearTimeout(operation.timer);
    if (!keepGuard) await operation.guard?.destroy().catch(() => undefined);
  };

  const open = (plan: FlyUpdatePlan, guard: PreparedGuard | null): PreparedOperation => {
    const operation: PreparedOperation = {
      id: randomBytes(18).toString('base64url'), plan, guard, expiresAt: options.now() + options.ttlMs, starting: false, timer: null,
    };
    operation.timer = setTimeout(() => { if (!operation.starting) void settle(operation, false); }, options.ttlMs);
    operation.timer.unref?.();
    prepared.set(operation.id, operation);
    return operation;
  };

  return { open, settle, get: (id: string) => prepared.get(id) };
}
