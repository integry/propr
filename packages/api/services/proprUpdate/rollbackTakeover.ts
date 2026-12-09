import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  FLY_ROLLBACK_REFUSED_METADATA_KEY,
  buildFlyMachineRollbackSwitch,
  createFlyMachineUpdateClient,
  flyMachineAppImage,
  flyRollbackCliCommand,
  flyRollbackRestorePlan,
  proprImageVersion,
  reconcileFailedFlySwitch,
  type FlyMachineUpdateClient,
  type FlyRollbackRestorePlan,
} from '@propr/shared';
import { readFlyTokenSecret } from './rollbackGuard.js';
import { markUpdateRolledBack, recordFailure } from './rollbackRestoreRecord.js';
import { createUpdateStore, type UpdateStore } from './updateStore.js';

/**
 * A rollback the guard took over (#4118, F3): the restore-only boot kept
 * failing, so the guard restarted the Machine, still on the update's image,
 * in this boot instead (the plan carries `takeover`). It does what that boot
 * would have, with the file system alone: no database driver, no Redis, no
 * `@propr/core`, nothing a broken boot could share with it.
 *
 *  1. the database is put back as the version rolled back to left it, from
 *     the copy the leaving version took before it migrated: the database it
 *     replaces is kept beside it first, as `rolled-back-database-<id>.sqlite`
 *     (with its WAL), exactly where the restore-only boot keeps it;
 *  2. the Machine is switched to the previous image with its own command;
 *  3. when the copy is missing or unreadable, or what the leaving version did
 *     to the database cannot be told, nothing is switched: the previous image
 *     would refuse the database. The refusal is written to the volume (for
 *     Settings, and a notification, once an instance boots on it), to the log,
 *     and to the Machine's metadata (for the guard and the page), and this
 *     boot stays up doing nothing, so Fly does not restart it.
 *
 * The record layout read here is the one @propr/core's databaseSnapshot.ts
 * writes (`<database dir>/propr-update/pre-migration-database.json`).
 */

const MANIFEST_FILE = 'pre-migration-database.json';
const KEPT_PREFIX = 'rolled-back-database-';
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');
/** The files SQLite keeps beside a database in WAL mode: they move with it. */
const SIDE_FILES = ['-wal', '-shm'];

interface Manifest {
  id: string;
  file: string | null;
  takenAt: string;
  takenBy: string;
  migrations: string[];
  pending: string[];
  restoredAt?: string;
  settledAt?: string;
  baselineUnknown?: string;
  stoppedBeforeMigrating?: string;
}

/** The SQLite file the instance opens, as @propr/core's connection.ts finds it. */
export function takeoverDatabaseFilename(env: NodeJS.ProcessEnv): string {
  if (env.DB_FILENAME?.trim()) return env.DB_FILENAME.trim();
  return path.join(env.DATA_DIR?.trim() || path.join(process.cwd(), 'data'), 'propr.sqlite');
}

function readManifest(dir: string): Manifest | null {
  const file = path.join(dir, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
    const valid = parsed && typeof parsed.id === 'string' && typeof parsed.takenBy === 'string'
      && (parsed.file === null || (typeof parsed.file === 'string' && path.basename(parsed.file) === parsed.file))
      && Array.isArray(parsed.migrations);
    return valid ? { ...parsed, pending: Array.isArray(parsed.pending) ? parsed.pending : [] } : null;
  } catch {
    return null;
  }
}

/** Whether `file` starts like a SQLite database (and is not cut short): the copy is only trusted when it does. */
function readableSqlite(file: string): boolean {
  try {
    if (statSync(file).size < 512) return false;
    const fd = openSync(file, 'r');
    try {
      const header = Buffer.alloc(SQLITE_HEADER.length);
      readSync(fd, header, 0, header.length, 0);
      return header.equals(SQLITE_HEADER);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export type TakeoverDatabaseOutcome =
  | { status: 'restored'; kept: string; takenAt: string }
  /** The database already fits the version rolled back to (nothing migrated it, or it was restored already). */
  | { status: 'compatible'; why: string }
  | { status: 'refused'; reason: string; kept: string | null };

/**
 * Restores the copy from before the update with the file system, when the
 * leaving version (`leaving`) migrated the database; see the module comment.
 * `target` is the version rolled back to.
 */
type Judgement =
  | { status: 'compatible'; why: string }
  | { status: 'refused'; reason: string }
  | { status: 'restore'; manifest: Manifest & { file: string }; source: string };

/** What the record on the volume says the database needs before `target` starts on it. */
function judgeDatabase(dir: string, leaving: string | null, target: string | null): Judgement {
  const manifest = readManifest(dir);
  const name = leaving ?? 'the new version';
  if (!manifest) return { status: 'refused', reason: `no readable record of what ${name} did to the database is on the volume (${path.join(dir, MANIFEST_FILE)})` };
  if (manifest.takenBy !== leaving) {
    // The leaving version never recorded its own boot: it failed before it reached its migrations.
    if (target && manifest.takenBy === target) return { status: 'compatible', why: `${name} stopped before it migrated the database` };
    return { status: 'refused', reason: `the record on the volume is from ${manifest.takenBy}, not from ${name} or from ${target ?? 'the version rolled back to'}, so what the database fits cannot be told` };
  }
  if (manifest.restoredAt) return { status: 'compatible', why: `the copy from before ${name} migrated it was restored at ${manifest.restoredAt}` };
  if (manifest.stoppedBeforeMigrating) return { status: 'compatible', why: `${name} stopped before it migrated the database` };
  if (manifest.pending.length === 0) return { status: 'compatible', why: `${name} had no migration to apply` };
  if (manifest.baselineUnknown) return { status: 'refused', reason: `what ${name} applied to the database is unknown (${manifest.baselineUnknown})` };
  if (!manifest.file) return { status: 'refused', reason: `${name} applied ${manifest.pending.length} migration(s) without taking a copy of the database first` };
  const source = path.join(dir, manifest.file);
  if (!existsSync(source)) return { status: 'refused', reason: `the copy of the database taken before ${name} migrated it (${source}) is missing` };
  if (!readableSqlite(source)) return { status: 'refused', reason: `the copy of the database taken before ${name} migrated it (${source}) is not a readable SQLite database` };
  return { status: 'restore', manifest: manifest as Manifest & { file: string }, source };
}

/** Moves the live database (with its WAL) aside as the kept copy, then puts the copy from before the update in its place. */
function swapInCopy(dbFilename: string, copy: { dir: string; manifest: Manifest; source: string }, log: (message: string) => void): string {
  const { dir, manifest, source } = copy;
  const kept = path.join(dir, `${KEPT_PREFIX}${manifest.id}.sqlite`);
  for (const suffix of ['', ...SIDE_FILES]) {
    rmSync(`${kept}${suffix}`, { force: true });
    if (existsSync(`${dbFilename}${suffix}`)) renameSync(`${dbFilename}${suffix}`, `${kept}${suffix}`);
  }
  try {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(KEPT_PREFIX) && !name.startsWith(path.basename(kept))) rmSync(path.join(dir, name), { force: true });
    }
  } catch (error) {
    log(`older kept databases could not be removed (${(error as Error).message})`);
  }
  const temporary = `${dbFilename}.restoring`;
  copyFileSync(source, temporary);
  const fd = openSync(temporary, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, dbFilename);
  return kept;
}

/**
 * Restores the copy from before the update with the file system, when the
 * leaving version (`leaving`) migrated the database; see the module comment.
 * `target` is the version rolled back to.
 */
export function restoreDatabaseForTakeover(input: {
  dbFilename: string;
  leaving: string | null;
  target: string | null;
  now?: () => number;
  log?: (message: string) => void;
}): TakeoverDatabaseOutcome {
  const log = input.log ?? (() => undefined);
  const dir = path.join(path.dirname(input.dbFilename), 'propr-update');
  const judged = judgeDatabase(dir, input.leaving, input.target);
  if (judged.status === 'compatible') return judged;
  if (judged.status === 'refused') return { ...judged, kept: existsSync(input.dbFilename) ? input.dbFilename : null };
  const { manifest, source } = judged;
  // The database the leaving version left is kept first, with its WAL, so nothing it wrote is lost.
  const kept = swapInCopy(input.dbFilename, { dir, manifest, source }, log);
  const at = new Date((input.now ?? Date.now)()).toISOString();
  writeFileSync(path.join(dir, MANIFEST_FILE), `${JSON.stringify({ ...manifest, restoredAt: at }, null, 2)}\n`, { mode: 0o600 });
  rmSync(source, { force: true });
  log(`restored the database as it was before ${input.leaving ?? 'the new version'} migrated it (copy taken ${manifest.takenAt}); the database it left is kept at ${kept}`);
  return { status: 'restored', kept, takenAt: manifest.takenAt };
}

export interface RollbackTakeoverDeps {
  plan: FlyRollbackRestorePlan;
  client: FlyMachineUpdateClient;
  dbFilename: string;
  app?: string | null;
  store?: Pick<UpdateStore, 'readRecord' | 'writeRecord'>;
  now?: () => number;
  log?: (message: string) => void;
}

export type RollbackTakeoverResult =
  | { status: 'switched'; database: TakeoverDatabaseOutcome['status'] }
  | { status: 'refused'; reason: string }
  | { status: 'stale' };

export async function runRollbackTakeover(deps: RollbackTakeoverDeps): Promise<RollbackTakeoverResult> {
  const { plan, client } = deps;
  const log = deps.log ?? (message => console.log(`[update-rollback] ${message}`));
  const now = deps.now ?? Date.now;
  const machine = await client.getMachine();
  const current = flyRollbackRestorePlan(machine.config);
  if (!current || current.requestedAt !== plan.requestedAt || current.toImage !== plan.toImage || flyMachineAppImage(machine.config) !== plan.fromImage) {
    log('the Machine no longer asks for this rollback; nothing was changed');
    return { status: 'stale' };
  }
  const leaving = proprImageVersion(plan.fromImage);
  const target = proprImageVersion(plan.toImage);
  log(`the rollback guard took over (${plan.takeover?.reason ?? 'the restore-only boot kept failing'}); restoring the database with the file system, then switching to ${plan.toImage}`);
  let database: TakeoverDatabaseOutcome;
  try {
    database = restoreDatabaseForTakeover({ dbFilename: deps.dbFilename, leaving, target, now, log });
  } catch (error) {
    database = { status: 'refused', kept: null, reason: `restoring the copy failed (${(error as Error).message})` };
  }
  if (database.status === 'refused') {
    const where = database.kept ? ` The database is unchanged, at ${database.kept}.` : '';
    const reason = `The rollback to ${target ?? plan.toImage} was not made: ${database.reason}, so ${target ?? 'the previous version'} would refuse the database. `
      + `The Machine was left as it is.${where} Restore the database (the copy from before the update, in ${path.join(path.dirname(deps.dbFilename), 'propr-update')}), `
      + `then roll back from a terminal with \`${flyRollbackCliCommand(deps.app)}\`.`;
    log(reason);
    recordFailure({ plan, store: deps.store, log }, reason, now);
    // The guard and the page read the refusal from the Machine: nothing here answers HTTP.
    await client.setMetadata?.(FLY_ROLLBACK_REFUSED_METADATA_KEY, reason.slice(0, 900))
      .catch(error => log(`the refusal could not be noted on the Machine (${(error as Error).message})`));
    return { status: 'refused', reason };
  }
  if (database.status === 'compatible') log(`the database needs no restore: ${database.why}`);
  markUpdateRolledBack({ plan, store: deps.store, log }, now, database.status === 'restored' ? database.kept : null);
  const update = buildFlyMachineRollbackSwitch(machine, plan.toImage);
  try {
    await client.updateMachine(update.body);
  } catch (error) {
    const { outcome } = await reconcileFailedFlySwitch(error, () => client.getMachine(), plan.toImage);
    if (outcome !== 'switched') throw error;
  }
  return { status: 'switched', database: database.status };
}

/** The taken-over boot's process: the plan and the token from its env, as the restore-only boot reads them. */
export async function runRollbackTakeoverFromEnv(
  plan: FlyRollbackRestorePlan,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Pick<RollbackTakeoverDeps, 'client'>> = {},
): Promise<RollbackTakeoverResult> {
  const app = env.FLY_APP_NAME?.trim();
  const machineId = env.FLY_MACHINE_ID?.trim();
  if (!app || !machineId) throw new Error('FLY_APP_NAME and FLY_MACHINE_ID are not set');
  if (!plan.tokenSecret) throw new Error('The rollback plan names no Fly secret for the token');
  const client = overrides.client ?? createFlyMachineUpdateClient({ app, machineId, token: readFlyTokenSecret(env, plan.tokenSecret), baseUrl: 'http://_api.internal:4280' });
  return runRollbackTakeover({ plan, client, app, dbFilename: takeoverDatabaseFilename(env), store: createUpdateStore(env) });
}
