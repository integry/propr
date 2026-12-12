import { createHash, timingSafeEqual } from 'node:crypto';
import { FLY_UPDATE_GUARD_ROLE } from '@propr/shared';

/** The rollback guard's configuration, key and status types (#4118); see rollbackGuard.ts. */

export const ROLLBACK_GUARD_PATH = '/api/updates/fly/guard';
export const ROLLBACK_GUARD_ENV = 'PROPR_UPDATE_GUARD';
/** The compiled entry in the app image (see docker/Dockerfile.app.prod: dist/ under /usr/src/app). */
export const ROLLBACK_GUARD_ENTRY = '/usr/src/app/dist/packages/api/services/proprUpdate/rollbackGuardMain.js';
export const ROLLBACK_GUARD_ROLE = FLY_UPDATE_GUARD_ROLE;
/** The largest request body the Fly proxy replays (`fly-replay`); a larger one is forwarded by the guard itself. */
export const FLY_REPLAY_MAX_BODY_BYTES = 1024 * 1024;
/**
 * How long the guard offers a rollback when started. An update that switched
 * and is not up yet keeps it until its automatic rollback could run.
 */
export const ROLLBACK_GUARD_LIFETIME_MS = 30 * 60_000;

export interface RollbackGuardConfig {
  app: string;
  /** The Machine being updated. */
  machineId: string;
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  /** sha256 (hex) of the one-time rollback key. */
  keyHash: string;
  /** The port the instance (and this guard) listens on. */
  port: number;
  /** Epoch ms after which the guard exits. */
  deadlineAt: number;
  /** The Fly secret holding the guard's token, which the rollback's restore-only boot reads too. */
  tokenSecret?: string | null;
  /** The image the guard runs; `fromImage` when not set. */
  image?: string;
  /**
   * A guard that only watches a rollback the instance itself starts (from
   * Settings) to `fromImage`: when it was asked for, and the Machine's
   * instance id before it, so a Machine back on `toImage` counts as a refused
   * rollback only once it restarted since.
   */
  watch?: { rollbackStartedAt: string; instanceId: string | null };
}

/** How a rollback a guard ran (or watches) stands, for the page. */
export type GuardRollbackStatus =
  | { phase: 'rolling_back'; image: string | null; automatic?: string }
  /** The Machine runs the image rolled back to, with its own command, and the instance answers /health. */
  | { phase: 'rolled_back'; image: string; automatic?: string }
  /** The restore-only boot refused the database (the Machine is back on the image it ran), or something else changed it. */
  | { phase: 'failed'; image: string | null; message: string; automatic?: string };

/** What the update returns to the administrator's page: where the guard is, and the key it accepts. */
export interface RollbackGuardHandle {
  machineId: string;
  url: string;
  key: string;
  expiresAt: string;
}

export function hashRollbackKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function keyMatches(key: unknown, keyHash: string): boolean {
  if (typeof key !== 'string' || !key) return false;
  const given = Buffer.from(hashRollbackKey(key), 'hex');
  const expected = Buffer.from(keyHash, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type JsonRecord = Record<string, unknown>;
export const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);
