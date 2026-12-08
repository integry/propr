import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PROPR_RESTORE_DATABASE_ENV } from '@propr/shared';
import { listAppliedMigrations, listShippedMigrations, type AppliedMigrationSource } from './migrationGate.js';

/**
 * The database side of a Fly self-update and its rollback (#4118).
 *
 * An update restarts the Machine on a newer image, which migrates the
 * database as it boots. The image an update replaced refuses to start on a
 * database migrated past it (DatabaseNewerThanCodeError), so switching the
 * image back is not enough to recover an update whose new image migrated and
 * then failed. So:
 *
 *  - before a Fly Machine applies migrations to a database that already has
 *    some, it copies the database (`VACUUM INTO`, a consistent copy) to
 *    `<database dir>/propr-update/`: nothing else uses the database yet, so
 *    the copy is the database exactly as the previous image left it. Without
 *    the copy the migrations are not applied and the boot stops: the database
 *    is unchanged, so the previous image still starts;
 *  - a rollback names the version it rolls back from in the Machine's env
 *    ({@link PROPR_RESTORE_DATABASE_ENV}). The image rolled back to, as it
 *    boots and before its migration gate, restores that version's copy when,
 *    and only when, the database has migrations it does not ship and the copy
 *    has none. The database being replaced is kept beside it first. Each copy
 *    is restored (or found not needed) once;
 *  - the rollback in Settings asks first ({@link describeRollbackDatabase}):
 *    restoring discards what changed since the update, so it is confirmed.
 *
 * Set `PROPR_UPDATE_DB_SNAPSHOT=off` to migrate without the copy.
 */

export const DATABASE_SNAPSHOT_ENV = 'PROPR_UPDATE_DB_SNAPSHOT';
const MANIFEST_FILE = 'pre-migration-database.json';
const SNAPSHOT_PREFIX = 'pre-migration-database-';
const KEPT_PREFIX = 'rolled-back-database-';

export interface PreMigrationSnapshot {
    id: string;
    /** File name of the copy, in {@link databaseSnapshotDir}. */
    file: string;
    takenAt: string;
    /** The ProPR version that took it as it booted, right before applying its migrations. */
    takenBy: string;
    /** Migrations the database had when it was copied. */
    migrations: string[];
    /** The migrations `takenBy` was about to apply. */
    pending: string[];
    /** A rollback from `takenBy` restored the copy. */
    restoredAt?: string;
    /** A rollback from `takenBy` found the database compatible: nothing was restored. */
    settledAt?: string;
}

/** The SQL and migration-table reads the snapshot needs (a Knex instance). */
export interface SnapshotDatabase extends AppliedMigrationSource {
    raw(sql: string, bindings: readonly string[]): PromiseLike<unknown>;
}

export interface DatabaseSnapshotContext {
    database: SnapshotDatabase;
    /** The migrations this build ships. */
    directory: string;
    /** The SQLite file the database is in. */
    dbFilename: string;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    log?: (message: string) => void;
}

/** Thrown before any migration runs when the database could not be copied first. */
export class DatabaseSnapshotError extends Error {
    constructor(reason: string, pending: string[]) {
        super(`The database could not be copied before applying ${pending.length} migration${pending.length === 1 ? '' : 's'} (${reason}), so none was applied: `
            + 'without the copy, a rollback to the previous image could not start on the migrated database. The database is unchanged, so the previous image still starts. '
            + `Free space on the volume, or set ${DATABASE_SNAPSHOT_ENV}=off to migrate without a copy.`);
        this.name = 'DatabaseSnapshotError';
    }
}

/** Where the copy (and the database a rollback replaced) are kept: next to the database. */
export function databaseSnapshotDir(dbFilename: string): string {
    return path.join(path.dirname(dbFilename), 'propr-update');
}

export function readPreMigrationSnapshot(dbFilename: string): PreMigrationSnapshot | null {
    const file = path.join(databaseSnapshotDir(dbFilename), MANIFEST_FILE);
    if (!existsSync(file)) return null;
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as PreMigrationSnapshot;
        const valid = parsed && typeof parsed.id === 'string' && typeof parsed.file === 'string' && path.basename(parsed.file) === parsed.file
            && typeof parsed.takenBy === 'string' && Array.isArray(parsed.migrations);
        return valid ? parsed : null;
    } catch {
        return null;
    }
}

function ensureDir(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
}

function writeManifest(dbFilename: string, snapshot: PreMigrationSnapshot): void {
    const dir = databaseSnapshotDir(dbFilename);
    ensureDir(dir);
    const temporary = path.join(dir, `.${MANIFEST_FILE}.${randomBytes(6).toString('hex')}.tmp`);
    try {
        writeFileSync(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, path.join(dir, MANIFEST_FILE));
    } finally {
        rmSync(temporary, { force: true });
    }
}

/** Copies the database to `dir/<file>`: consistent, with what is still in the WAL. */
async function copyDatabase(database: SnapshotDatabase, dir: string, file: string): Promise<void> {
    ensureDir(dir);
    const temporary = path.join(dir, `.${file}.tmp`);
    try {
        await database.raw('VACUUM INTO ?', [temporary]);
        chmodSync(temporary, 0o600);
        renameSync(temporary, path.join(dir, file));
    } finally {
        rmSync(temporary, { force: true });
    }
}

/** Removes the files in `dir` with `prefix` other than `keep` (older copies, leftovers of an interrupted one). */
function removeOtherCopies(dir: string, prefix: string, keep: string): void {
    for (const name of readdirSync(dir)) {
        if (name !== keep && (name.startsWith(prefix) || name.startsWith(`.${prefix}`))) rmSync(path.join(dir, name), { force: true });
    }
}

function snapshotsDisabled(env: NodeJS.ProcessEnv): boolean {
    return /^(0|off|false|no)$/i.test(env[DATABASE_SNAPSHOT_ENV]?.trim() ?? '');
}

export type SnapshotOutcome =
    | { status: 'skipped'; reason: 'not_fly' | 'disabled' | 'new_database' | 'nothing_pending' }
    | { status: 'kept' | 'taken'; snapshot: PreMigrationSnapshot };

/**
 * Run right before migrations are applied on a Fly Machine: copies the
 * database when it has migrations already and this build is about to apply
 * more. A copy this version took on an earlier boot is kept (that boot may
 * have applied some migrations before it stopped). Throws
 * {@link DatabaseSnapshotError} when the copy cannot be made.
 */
export async function snapshotDatabaseBeforeMigrations(context: DatabaseSnapshotContext & { version: string }): Promise<SnapshotOutcome> {
    const env = context.env ?? process.env;
    if (!env.FLY_APP_NAME?.trim()) return { status: 'skipped', reason: 'not_fly' };
    if (snapshotsDisabled(env)) return { status: 'skipped', reason: 'disabled' };
    const applied = await listAppliedMigrations(context.database);
    if (applied.length === 0) return { status: 'skipped', reason: 'new_database' };
    const appliedSet = new Set(applied);
    const pending = (await listShippedMigrations(context.directory)).filter(name => !appliedSet.has(name));
    if (pending.length === 0) return { status: 'skipped', reason: 'nothing_pending' };

    const dir = databaseSnapshotDir(context.dbFilename);
    const existing = readPreMigrationSnapshot(context.dbFilename);
    if (existing && existing.takenBy === context.version && !existing.restoredAt && !existing.settledAt
        && existsSync(path.join(dir, existing.file)) && existing.migrations.every(name => appliedSet.has(name))) {
        return { status: 'kept', snapshot: existing };
    }
    const id = randomBytes(6).toString('hex');
    const snapshot: PreMigrationSnapshot = {
        id, file: `${SNAPSHOT_PREFIX}${id}.sqlite`, takenAt: new Date((context.now ?? Date.now)()).toISOString(),
        takenBy: context.version, migrations: applied, pending,
    };
    try {
        await copyDatabase(context.database, dir, snapshot.file);
        writeManifest(context.dbFilename, snapshot);
    } catch (error) {
        throw new DatabaseSnapshotError(error instanceof Error ? error.message : String(error), pending);
    }
    // Only now, with the new copy recorded, is an older one no longer needed.
    removeOtherCopies(dir, SNAPSHOT_PREFIX, snapshot.file);
    (context.log ?? (() => undefined))(`[update] Copied the database before applying ${pending.length} migration(s); a rollback restores it if needed.`);
    return { status: 'taken', snapshot };
}

export type RestoreOutcome =
    | { status: 'not_requested' }
    | { status: 'no_snapshot' | 'other_version' | 'already_settled' | 'not_needed' | 'incompatible' | 'unrelated'; detail: string }
    | { status: 'restored'; snapshot: PreMigrationSnapshot; kept: string | null };

interface SqliteFile { backup(destination: string): Promise<unknown>; close(): void }
type SqliteOpener = (filename: string) => SqliteFile;

const openReadonly: SqliteOpener = filename => {
    const Database = createRequire(import.meta.url)('better-sqlite3') as new (file: string, options: { readonly: boolean; fileMustExist: boolean }) => SqliteFile;
    return new Database(filename, { readonly: true, fileMustExist: true });
};

/**
 * Run as the image a rollback switched to boots, before its migration gate:
 * restores the copy the version rolled back from took before migrating, when
 * the rollback asked for it and the database has migrations this build does
 * not ship. The SQLite backup API writes the copy into the database in one
 * transaction, so a connection already open sees it. Anything else is left
 * to the migration gate, which refuses a database newer than this build.
 */
export async function restoreDatabaseForRollback(context: DatabaseSnapshotContext & { open?: SqliteOpener }): Promise<RestoreOutcome> {
    const env = context.env ?? process.env;
    const log = context.log ?? (() => undefined);
    const from = env[PROPR_RESTORE_DATABASE_ENV]?.trim();
    if (!from) return { status: 'not_requested' };
    const skip = (status: Exclude<RestoreOutcome['status'], 'not_requested' | 'restored'>, detail: string, quiet = false): RestoreOutcome => {
        if (!quiet) log(`[update] The rollback from ${from} asked to restore the database copy taken before it migrated; ${detail}`);
        return { status, detail };
    };
    const snapshot = readPreMigrationSnapshot(context.dbFilename);
    if (!snapshot) return skip('no_snapshot', 'no copy is on the volume, so nothing was restored.');
    if (snapshot.takenBy !== from) return skip('other_version', `the copy on the volume was taken by ${snapshot.takenBy}, so nothing was restored.`);
    if (snapshot.restoredAt || snapshot.settledAt) return skip('already_settled', 'it was handled on an earlier boot.', true);

    const shipped = new Set(await listShippedMigrations(context.directory));
    const applied = await listAppliedMigrations(context.database);
    const newer = applied.filter(name => !shipped.has(name));
    const settledAt = new Date((context.now ?? Date.now)()).toISOString();
    if (newer.length === 0) {
        writeManifest(context.dbFilename, { ...snapshot, settledAt });
        return skip('not_needed', `${from} had not migrated it past this version, so it was kept as it is.`);
    }
    const copyTooNew = snapshot.migrations.filter(name => !shipped.has(name));
    if (copyTooNew.length > 0) {
        return skip('incompatible', `the copy itself has ${copyTooNew.length} migration(s) this version does not ship (latest: ${copyTooNew.sort().at(-1)}), so nothing was restored.`);
    }
    const appliedSet = new Set(applied);
    if (!snapshot.migrations.every(name => appliedSet.has(name))) {
        return skip('unrelated', 'the database does not descend from the copy (it lacks migrations the copy has), so nothing was restored.');
    }
    const dir = databaseSnapshotDir(context.dbFilename);
    const source = path.join(dir, snapshot.file);
    if (!existsSync(source)) return skip('no_snapshot', `its file ${snapshot.file} is missing, so nothing was restored.`);

    // What the rolled-back version left is kept, so nothing it wrote is lost for good.
    let kept: string | null = `${KEPT_PREFIX}${snapshot.id}.sqlite`;
    try {
        await copyDatabase(context.database, dir, kept);
        removeOtherCopies(dir, KEPT_PREFIX, kept);
    } catch (error) {
        kept = null;
        log(`[update] The database could not be kept before the restore (${error instanceof Error ? error.message : String(error)}); restoring anyway, as the rollback asked.`);
    }
    const copy = (context.open ?? openReadonly)(source);
    try {
        await copy.backup(context.dbFilename);
    } finally {
        copy.close();
    }
    writeManifest(context.dbFilename, { ...snapshot, restoredAt: settledAt });
    rmSync(source, { force: true });
    log(`[update] Restored the database as it was before ${from} migrated it (copy taken ${snapshot.takenAt}; it undoes ${newer.length} migration(s), latest: ${[...newer].sort().at(-1)}). `
        + (kept ? `The database ${from} left is kept at ${path.join(dir, kept)}.` : 'The database it replaced could not be kept.'));
    return { status: 'restored', snapshot, kept: kept ? path.join(dir, kept) : null };
}

/** What a rollback from the running version does to the database. */
export type RollbackDatabaseState =
    /** The version rolled back to starts on the database as it is. */
    | { kind: 'compatible' }
    /** The running version migrated it: the copy from before is restored, discarding changes since `snapshotTakenAt`. */
    | { kind: 'restore'; snapshotTakenAt: string; migrations: string[] }
    /** The running version migrated it and the copy from before is missing: the version rolled back to would not start. */
    | { kind: 'unavailable'; migrations: string[] };

/**
 * Whether the version the running one replaced can start on the database: the
 * running version copied it before applying its migrations; every migration
 * applied since is one the previous version does not ship. No copy by this
 * version means it applied none (with copies on).
 */
export async function describeRollbackDatabase(context: Pick<DatabaseSnapshotContext, 'database' | 'dbFilename'> & { version: string }): Promise<RollbackDatabaseState> {
    const snapshot = readPreMigrationSnapshot(context.dbFilename);
    if (!snapshot || snapshot.takenBy !== context.version || snapshot.restoredAt || snapshot.settledAt) return { kind: 'compatible' };
    const before = new Set(snapshot.migrations);
    const migrations = (await listAppliedMigrations(context.database)).filter(name => !before.has(name));
    if (migrations.length === 0) return { kind: 'compatible' };
    return existsSync(path.join(databaseSnapshotDir(context.dbFilename), snapshot.file))
        ? { kind: 'restore', snapshotTakenAt: snapshot.takenAt, migrations }
        : { kind: 'unavailable', migrations };
}
