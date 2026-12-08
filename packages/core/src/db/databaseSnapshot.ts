import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { legacyReleaseMigrations } from './legacyReleaseMigrations.js';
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
 *  - every boot on a Fly Machine records, before applying migrations, which
 *    version it is and which migrations the database had (its provenance, in
 *    `<database dir>/propr-update/`). When it is about to apply some to a
 *    database that already has some, it also copies the database first
 *    (`VACUUM INTO`, a consistent copy): nothing else uses the database yet,
 *    so the copy is the database exactly as the previous image left it.
 *    Without the copy the migrations are not applied and the boot stops: the
 *    database is unchanged, so the previous image still starts. That is
 *    recorded too (written before the copy is attempted, and again once it
 *    failed), so a rollback from this version switches back without a restore;
 *    `PROPR_UPDATE_DB_SNAPSHOT=off` skips the copy, never the provenance;
 *  - a rollback is decided from the migrations the version rolled back to
 *    ships, when known, and that record ({@link describeRollbackDatabase}):
 *    it starts on the database when it ships every migration there; otherwise
 *    only after the copy is restored, and only when the database the running
 *    version started on fits it (else refused). With
 *    no record of the running version's own boot, the database is judged
 *    against the migrations the version rolled back to ships, as that version
 *    recorded them when it booted here (every boot on a Fly Machine records
 *    them, in `migration-inventories.json`), or, for a release published
 *    before those records, as its release tag ships them
 *    (legacyReleaseMigrations.ts); without either the rollback is refused as
 *    unknown;
 *  - the restore runs in the version rolled back FROM, never in the one rolled
 *    back to, which may be an image published before any of this existed:
 *    a rollback first restarts the Machine on its current image in a
 *    restore-only boot (packages/api/services/proprUpdate/rollbackRestore.ts),
 *    which restores the copy ({@link restoreDatabaseBeforeRollback}) and only
 *    then switches the Machine to the previous image through the Machines API.
 *    The database being replaced is kept beside it first.
 */

export const DATABASE_SNAPSHOT_ENV = 'PROPR_UPDATE_DB_SNAPSHOT';
const MANIFEST_FILE = 'pre-migration-database.json';
/** The migrations each version ships, recorded by its own boots here: what a rollback to it is checked against. */
const INVENTORY_FILE = 'migration-inventories.json';
/** Versions whose inventory is kept (the most recently booted ones). */
const INVENTORIES_KEPT = 8;
const SNAPSHOT_PREFIX = 'pre-migration-database-';
const KEPT_PREFIX = 'rolled-back-database-';

export interface PreMigrationSnapshot {
    id: string;
    /**
     * File name of the copy, in {@link databaseSnapshotDir}; null when no copy
     * was taken (nothing to apply, a new database, or copies turned off).
     */
    file: string | null;
    takenAt: string;
    /** The ProPR version that recorded it as it booted, right before applying its migrations. */
    takenBy: string;
    /** Migrations the database had when that version booted (before it applied any). */
    migrations: string[];
    /** The migrations `takenBy` was about to apply. */
    pending: string[];
    /** A rollback from `takenBy` restored the copy. */
    restoredAt?: string;
    /** A rollback from `takenBy` found the database compatible: nothing was restored. */
    settledAt?: string;
    /**
     * Set when `takenBy` booted without the record of what the database had
     * before it (deleted or unreadable after an earlier boot): `migrations`
     * is then only what it found, not what it started from, and a rollback
     * from it is refused as unknown. The reason why.
     */
    baselineUnknown?: string;
    /**
     * Set while `takenBy` is copying the database, and kept when the copy
     * failed: it stopped before applying any migration, so the database is as
     * `migrations` says and a rollback from it needs no restore. Its next boot
     * does not keep this record: it tries the copy again. The reason why.
     */
    stoppedBeforeMigrating?: string;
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

/** Thrown before any migration runs when the database could not be copied (or its provenance recorded) first. */
export class DatabaseSnapshotError extends Error {
    constructor(reason: string, pending: string[]) {
        super(`The database could not be copied before applying ${pending.length} migration${pending.length === 1 ? '' : 's'} (${reason}), so none was applied: `
            + 'without the copy, a rollback to the previous image could not start on the migrated database. The database is unchanged, so the previous image still starts. '
            + `Free space on the volume, or set ${DATABASE_SNAPSHOT_ENV}=off to migrate without a copy (a rollback is then refused once migrations were applied).`);
        this.name = 'DatabaseSnapshotError';
    }
}

/** Where the copy (and the database a rollback replaced) are kept: next to the database. */
export function databaseSnapshotDir(dbFilename: string): string {
    return path.join(path.dirname(dbFilename), 'propr-update');
}

const isNameList = (value: unknown): value is string[] => Array.isArray(value) && value.every(name => typeof name === 'string');

/** The record the last version to boot here left; null when there is none or it cannot be read. */
export function readPreMigrationSnapshot(dbFilename: string): PreMigrationSnapshot | null {
    const file = path.join(databaseSnapshotDir(dbFilename), MANIFEST_FILE);
    if (!existsSync(file)) return null;
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as PreMigrationSnapshot;
        const valid = parsed && typeof parsed.id === 'string'
            && (parsed.file === null || (typeof parsed.file === 'string' && path.basename(parsed.file) === parsed.file))
            && typeof parsed.takenBy === 'string' && typeof parsed.takenAt === 'string' && isNameList(parsed.migrations)
            && (parsed.baselineUnknown === undefined || typeof parsed.baselineUnknown === 'string')
            && (parsed.stoppedBeforeMigrating === undefined || (typeof parsed.stoppedBeforeMigrating === 'string' && parsed.file === null));
        return valid ? { ...parsed, pending: isNameList(parsed.pending) ? parsed.pending : [] } : null;
    } catch {
        return null;
    }
}

function ensureDir(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
}

function writeJsonFile(dbFilename: string, name: string, value: unknown): void {
    const dir = databaseSnapshotDir(dbFilename);
    ensureDir(dir);
    const temporary = path.join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
    try {
        writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, path.join(dir, name));
    } finally {
        rmSync(temporary, { force: true });
    }
}

function writeManifest(dbFilename: string, snapshot: PreMigrationSnapshot): void {
    writeJsonFile(dbFilename, MANIFEST_FILE, snapshot);
}

interface MigrationInventory { recordedAt: string; migrations: string[] }

/** The inventories on the volume, by version; empty when there are none or the file cannot be read. */
function readMigrationInventories(dbFilename: string): Record<string, MigrationInventory> {
    const file = path.join(databaseSnapshotDir(dbFilename), INVENTORY_FILE);
    if (!existsSync(file)) return {};
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const inventories: Record<string, MigrationInventory> = {};
        for (const [version, entry] of Object.entries(parsed as Record<string, unknown>)) {
            const candidate = entry as Partial<MigrationInventory> | null;
            if (candidate && typeof candidate.recordedAt === 'string' && isNameList(candidate.migrations)) {
                inventories[version] = { recordedAt: candidate.recordedAt, migrations: candidate.migrations };
            }
        }
        return inventories;
    } catch {
        return {};
    }
}

/**
 * The migrations `version` ships, as its own boot on this volume recorded
 * them; null when no boot of it recorded them here (a release that predates
 * the inventory, or one that never ran here).
 */
export function readMigrationInventory(dbFilename: string, version: string): string[] | null {
    const inventories = readMigrationInventories(dbFilename);
    return Object.hasOwn(inventories, version) ? inventories[version].migrations : null;
}

/** Records the migrations the booting version ships, keeping the inventories of the most recently booted versions. */
function recordMigrationInventory(dbFilename: string, version: string, migrations: string[], recordedAt: string): void {
    const inventories = { ...readMigrationInventories(dbFilename), [version]: { recordedAt, migrations } };
    const kept = Object.entries(inventories)
        .sort(([nameA, a], [nameB, b]) => (nameA === version ? -1 : nameB === version ? 1 : b.recordedAt.localeCompare(a.recordedAt)))
        .slice(0, INVENTORIES_KEPT);
    writeJsonFile(dbFilename, INVENTORY_FILE, Object.fromEntries(kept));
}

function tryWriteManifest(dbFilename: string, snapshot: PreMigrationSnapshot): boolean {
    try {
        writeManifest(dbFilename, snapshot);
        return true;
    } catch {
        return false;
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
function removeOtherCopies(dir: string, prefix: string, keep: string | null): void {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
        if (name !== keep && (name.startsWith(prefix) || name.startsWith(`.${prefix}`))) rmSync(path.join(dir, name), { force: true });
    }
}

function snapshotsDisabled(env: NodeJS.ProcessEnv): boolean {
    return /^(0|off|false|no)$/i.test(env[DATABASE_SNAPSHOT_ENV]?.trim() ?? '');
}

/**
 * Why the provenance was recorded without a copy. `provenance_lost`: the
 * record of what the database had before this version first booted is gone
 * (or unreadable), so what it applied is unknown; a copy now would be of the
 * database as this version may already have migrated it.
 */
type RecordReason = 'disabled' | 'new_database' | 'nothing_pending' | 'provenance_lost';

export type SnapshotOutcome =
    | { status: 'skipped'; reason: 'not_fly' }
    /** The provenance was recorded without a copy: nothing to apply, a new database, or copies turned off. */
    | { status: 'recorded'; reason: RecordReason; snapshot: PreMigrationSnapshot }
    | { status: 'kept' | 'taken'; snapshot: PreMigrationSnapshot };

/**
 * Run right before migrations are applied on a Fly Machine: records which
 * version boots on which migrations, and copies the database when it has
 * migrations already and this build is about to apply more (unless copies
 * are off). A record this version made on an earlier boot is kept (that boot
 * may have applied some migrations before it stopped, so it alone says what
 * the database had before), also when its copy is gone: a rollback is then
 * `unavailable`, never re-derived from the migrated database. When there is
 * no readable record at all on a database that has migrations, what this
 * version applied before is only known for a first update from a release
 * that recorded nothing and has migrations to apply now; otherwise the
 * record says it is unknown (see {@link lostProvenance}). Throws {@link DatabaseSnapshotError} when the copy
 * cannot be made; a record without a copy that cannot be written is logged:
 * a rollback from this version is then refused as unknown, never guessed.
 */
export async function snapshotDatabaseBeforeMigrations(context: DatabaseSnapshotContext & { version: string }): Promise<SnapshotOutcome> {
    const env = context.env ?? process.env;
    if (!env.FLY_APP_NAME?.trim()) return { status: 'skipped', reason: 'not_fly' };
    const applied = await listAppliedMigrations(context.database);
    const appliedSet = new Set(applied);
    const shipped = await listShippedMigrations(context.directory);
    const pending = shipped.filter(name => !appliedSet.has(name));
    const log = context.log ?? (() => undefined);

    // Read before this boot records its own: a boot of this version reached this point here before.
    const bootedBefore = readMigrationInventory(context.dbFilename, context.version) !== null;
    try {
        recordMigrationInventory(context.dbFilename, context.version, shipped, new Date((context.now ?? Date.now)()).toISOString());
    } catch (error) {
        log(`[update] Could not record the migrations ${context.version} ships (${error instanceof Error ? error.message : String(error)}); `
            + `a rollback to ${context.version} from a later version that left no record of its own boot will be refused.`);
    }

    const existing = readPreMigrationSnapshot(context.dbFilename);
    if (existing && isOwnRecord(existing, context, appliedSet)) {
        if (existing.file && !existing.restoredAt && !existsSync(path.join(databaseSnapshotDir(context.dbFilename), existing.file))) {
            log(`[update] The copy of the database taken before ${context.version} migrated it is gone; its record is kept, and a rollback from this version is refused.`);
        }
        return { status: 'kept', snapshot: existing };
    }
    const id = randomBytes(6).toString('hex');
    const record = (file: string | null, baselineUnknown?: string): PreMigrationSnapshot => ({
        id, file, takenAt: new Date((context.now ?? Date.now)()).toISOString(), takenBy: context.version, migrations: applied, pending,
        ...(baselineUnknown ? { baselineUnknown } : {}),
    });
    const lost = existing ? null : lostProvenance(context.dbFilename, context.version, { applied: applied.length, pending: pending.length }, bootedBefore);
    if (lost) return recordWithoutCopy(context, record(null, lost), 'provenance_lost');
    const reason = applied.length === 0 ? 'new_database' : pending.length === 0 ? 'nothing_pending' : snapshotsDisabled(env) ? 'disabled' : null;
    if (reason) return recordWithoutCopy(context, record(null), reason);

    return copyBeforeMigrating(context, record, `${SNAPSHOT_PREFIX}${id}.sqlite`);
}

/**
 * Copies the database before migrations apply and records the copy; a
 * record that this version stopped before migrating is written first and
 * stays in place when the copy fails.
 */
async function copyBeforeMigrating(
    context: DatabaseSnapshotContext & { version: string },
    record: (file: string | null) => PreMigrationSnapshot,
    file: string,
): Promise<SnapshotOutcome> {
    const snapshot = record(file);
    const { pending } = snapshot;
    const dir = databaseSnapshotDir(context.dbFilename);
    const log = context.log ?? (() => undefined);
    // Recorded before the copy (a small file, written while the copy has not yet used the space): until the
    // record with the copy replaces it, this version has applied nothing, and a rollback from it says so.
    const stopped = (reason: string): PreMigrationSnapshot => ({ ...record(null), stoppedBeforeMigrating: reason });
    let stoppedRecorded = tryWriteManifest(context.dbFilename, stopped('the copy of the database was being taken'));
    try {
        await copyDatabase(context.database, dir, snapshot.file as string);
        writeManifest(context.dbFilename, snapshot);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
            rmSync(path.join(dir, snapshot.file as string), { force: true });
        } catch {
            // Nothing was written there (its directory could not be made).
        }
        // Again with the reason, now that a failed copy's partial file is gone (it may have taken the space).
        stoppedRecorded = tryWriteManifest(context.dbFilename, stopped(`the copy failed: ${message}`)) || stoppedRecorded;
        if (!stoppedRecorded) log(`[update] Could not record that ${context.version} stopped before applying migrations; a rollback from this version will be refused as unknown.`);
        throw new DatabaseSnapshotError(message, pending);
    }
    // Only now, with the new copy recorded, is an older one no longer needed.
    removeOtherCopies(dir, SNAPSHOT_PREFIX, snapshot.file);
    log(`[update] Copied the database before applying ${pending.length} migration(s); a rollback restores it if needed.`);
    return { status: 'taken', snapshot };
}

/**
 * A record this version made on an earlier boot, still in force: it alone
 * says what the database had before this version migrated, whether or not
 * its copy is still there (a missing copy makes a rollback unavailable; a
 * record made now would claim this version applied nothing).
 */
function isOwnRecord(existing: PreMigrationSnapshot, context: { version: string }, applied: Set<string>): boolean {
    // A record of a boot that stopped before migrating is replaced: this boot copies (or records) again.
    return existing.takenBy === context.version && !existing.restoredAt && !existing.settledAt && !existing.stoppedBeforeMigrating
        && existing.migrations.every(name => applied.has(name));
}

/**
 * Why, with no readable record on the volume, what the booting version
 * applied before cannot be told (null when it can). A new database has
 * nothing to tell. Evidence that a record was made here (the record file
 * unreadable, a copy left without its record) means it was lost: this version
 * may have migrated on an earlier boot. With nothing to apply, the database
 * may equally be one this version already migrated before its record was
 * lost; and so may one a boot of this version already reached its record on
 * (`bootedBefore`: its inventory is on the volume), whatever is still left to
 * apply. Only a database with migrations to apply and no trace of any record
 * (the first update from a release that recorded nothing) is as the previous
 * version left it.
 */
function lostProvenance(
    dbFilename: string,
    version: string,
    { applied, pending }: { applied: number; pending: number },
    bootedBefore: boolean,
): string | null {
    if (applied === 0) return null;
    const dir = databaseSnapshotDir(dbFilename);
    if (existsSync(path.join(dir, MANIFEST_FILE))) return 'the record of the migrations the database had before this version started is unreadable';
    let names: string[] = [];
    try {
        names = existsSync(dir) ? readdirSync(dir) : [];
    } catch {
        // Not a readable directory: no copy is there, and writing one fails on its own (the boot stops).
    }
    if (names.some(name => name.startsWith(SNAPSHOT_PREFIX))) {
        return 'a copy of the database is on the volume without the record of what it was taken before';
    }
    if (bootedBefore) return `no record of the migrations the database had before ${version} first started is on the volume, though ${version} started here before and may have applied some then`;
    if (pending === 0) return 'no record of the migrations the database had before this version first started is on the volume, and it may have applied them itself';
    return null;
}

/** Records the provenance without a copy; one that migrations depend on (copies off) stops the boot if it cannot be written. */
function recordWithoutCopy(
    context: DatabaseSnapshotContext,
    snapshot: PreMigrationSnapshot,
    reason: RecordReason,
): SnapshotOutcome {
    const log = context.log ?? (() => undefined);
    try {
        writeManifest(context.dbFilename, snapshot);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (reason === 'disabled') throw new DatabaseSnapshotError(message, snapshot.pending);
        log(`[update] Could not record the database's migrations before this boot (${message}); a rollback from this version will be refused.`);
        return { status: 'recorded', reason, snapshot };
    }
    // A copy left without its record is kept for whoever recovers by hand: nothing here can say what it is.
    if (reason !== 'provenance_lost') removeOtherCopies(databaseSnapshotDir(context.dbFilename), SNAPSHOT_PREFIX, null);
    if (reason === 'provenance_lost') {
        log(`[update] What ${snapshot.takenBy} applied to the database is unknown (${snapshot.baselineUnknown}); a rollback from this version will be refused.`);
    }
    if (reason === 'disabled') {
        log(`[update] ${DATABASE_SNAPSHOT_ENV}=off: applying ${snapshot.pending.length} migration(s) without a copy; a rollback to the previous image is refused from now on.`);
    }
    return { status: 'recorded', reason, snapshot };
}

/** What a rollback from the running version does to the database. */
export type RollbackDatabaseState =
    /** The version rolled back to starts on the database as it is: the running version applied no migration. */
    | { kind: 'compatible' }
    /** The running version migrated it: the copy from before is restored, discarding changes since `snapshotTakenAt`. */
    | { kind: 'restore'; snapshotTakenAt: string; migrations: string[] }
    /** The running version migrated it and no copy from before is on the volume: the version rolled back to would not start. */
    | { kind: 'unavailable'; migrations: string[] }
    /**
     * Whether the version rolled back to starts on the database cannot be established (nothing says what the running
     * version applied, or what the version rolled back to ships), or it cannot start even after a restore: refused, never guessed.
     */
    | { kind: 'unknown'; reason: string };

/** Who may describe a rollback: the running `version`, and the version it goes back to when known. */
export interface RollbackDatabaseContext extends Pick<DatabaseSnapshotContext, 'database' | 'dbFilename'> {
    /** The running version (the one rolled back from). */
    version: string;
    /** The version rolled back to; with what it ships known, that decides; without it, only the running version's own record does. */
    rollbackTo?: string | null;
}

/**
 * Whether the version the running one replaced can start on the database.
 *
 * What decides it is the migration set of the version rolled back to, as
 * that version recorded it when it booted here (its inventory, or its own
 * record: what it found plus what it applied, as the migration gate ran
 * first), or for a release published before those records, as its release
 * tag ships it ({@link legacyReleaseMigrations}). Every migration applied is
 * in that set: it starts on the database as it is, `compatible`, whatever
 * else is (or is not) known about what the running version applied.
 *
 * Otherwise the record the running version made as it booted says what to
 * undo: every migration applied since is one the version rolled back to did
 * not run on, and the copy taken before is restored (`restore`). That copy is
 * only offered when the database the running version started on fits the
 * version rolled back to: a database a third version had already migrated
 * past it (a later dashboard deploy on an older pin, say, updated forward from
 * there) is refused, as is a record that says the running version applied
 * nothing while the database still has migrations the version rolled back to
 * does not ship. With the version rolled back to but without its set (a
 * version neither recorded here nor listed), the record cannot tell whether
 * it starts: `unknown`. Without the version rolled back to, the record alone
 * decides.
 *
 * Without that record, the running version either never reached its
 * migrations (a new image that failed early in its boot, B1) or lost its
 * record, maybe after applying some. Which one is not told from what it
 * still has to apply: a partial migration leaves migrations pending too.
 * Only the set of the version rolled back to decides then; without the
 * version rolled back to, without its set, or with a record of a third
 * version: `unknown`, never guessed.
 */
export async function describeRollbackDatabase(context: RollbackDatabaseContext): Promise<RollbackDatabaseState> {
    const snapshot = readPreMigrationSnapshot(context.dbFilename);
    if (!snapshot || snapshot.takenBy !== context.version) return describeBeforeOwnRecord(context, snapshot);
    const target = context.rollbackTo?.trim() || null;
    const applied = await listAppliedMigrations(context.database);
    const shipped = target ? targetMigrations(context.dbFilename, target, null) : null;
    const beyondTarget = shipped ? notIn(applied, shipped) : null;
    // The version rolled back to ships every migration the database has: it starts on it as it is.
    if (beyondTarget && beyondTarget.length === 0) return { kind: 'compatible' };
    if (snapshot.baselineUnknown) return { kind: 'unknown', reason: snapshot.baselineUnknown };
    if (target && !shipped) {
        return { kind: 'unknown', reason: `no record of the migrations ${target}, the version rolled back to, ships is on the volume, so whether it starts on the database ${context.version} found cannot be told` };
    }
    if (target && shipped) {
        const baselineBeyond = notIn(snapshot.migrations, shipped);
        if (baselineBeyond.length > 0) {
            return {
                kind: 'unknown',
                reason: `the database already had ${baselineBeyond.length} migration(s) ${target} does not ship when ${context.version} started (latest: ${latestOf(baselineBeyond)}), `
                    + `so neither switching back nor restoring the copy from before ${context.version} started lets ${target} start`,
            };
        }
    }
    const before = new Set(snapshot.migrations);
    const migrations = applied.filter(name => !before.has(name));
    if (migrations.length === 0) return { kind: 'compatible' };
    return snapshot.file && !snapshot.restoredAt && existsSync(path.join(databaseSnapshotDir(context.dbFilename), snapshot.file))
        ? { kind: 'restore', snapshotTakenAt: snapshot.takenAt, migrations }
        : { kind: 'unavailable', migrations };
}

const notIn = (names: readonly string[], known: readonly string[]): string[] => {
    const set = new Set(known);
    return names.filter(name => !set.has(name));
};

const latestOf = (names: readonly string[]): string | undefined => [...names].sort().at(-1);

/**
 * The migrations `target` ships: as it recorded them when it booted here
 * (its inventory, or its own record `targetRecord`); for a release that
 * predates those records, as its release tag ships them. Null when none says.
 */
function targetMigrations(dbFilename: string, target: string, targetRecord: PreMigrationSnapshot | null): string[] | null {
    return readMigrationInventory(dbFilename, target)
        ?? (targetRecord ? [...targetRecord.migrations, ...targetRecord.pending] : null)
        ?? legacyReleaseMigrations(target);
}

/** The database when the running version left no record of its own boot (see {@link describeRollbackDatabase}). */
async function describeBeforeOwnRecord(context: RollbackDatabaseContext, snapshot: PreMigrationSnapshot | null): Promise<RollbackDatabaseState> {
    const target = context.rollbackTo?.trim() || null;
    const missing = `no readable record of the migrations ${context.version} found when it started is on the volume`;
    if (!target) return { kind: 'unknown', reason: missing };
    if (snapshot && snapshot.takenBy !== target) {
        return { kind: 'unknown', reason: `the record on the volume is from ${snapshot.takenBy}, not from the running ${context.version} or from ${target}, the version rolled back to` };
    }
    const inventory = targetMigrations(context.dbFilename, target, snapshot);
    if (!inventory) return { kind: 'unknown', reason: `${missing}, and no record of the migrations ${target}, the version rolled back to, ships is on it` };
    const beyond = notIn(await listAppliedMigrations(context.database), inventory);
    return beyond.length === 0
        ? { kind: 'compatible' }
        : { kind: 'unknown', reason: `the database has ${beyond.length} migration(s) ${target} does not ship (latest: ${latestOf(beyond)}), and no record says ${context.version} applied them` };
}

export type RollbackRestoreOutcome =
    /** Nothing to restore: the version rolled back to starts on the database as it is. */
    | { status: 'compatible' }
    /** `kept`: where the database the restore replaced is kept; a restore never runs without it. */
    | { status: 'restored'; snapshot: PreMigrationSnapshot; undone: string[]; kept: string }
    /**
     * The version rolled back to could not start on the database, and nothing here can change that;
     * or (`keepFailed`) the database could not be kept before the restore, so it was left as it is;
     * `unknown`: whether it could start cannot be told, so nothing was risked.
     */
    | { status: 'refused'; reason: string; keepFailed?: true; unknown?: true };

interface SqliteFile { backup(destination: string): Promise<unknown>; close(): void }
type SqliteOpener = (filename: string) => SqliteFile;

const openReadonly: SqliteOpener = filename => {
    const Database = createRequire(import.meta.url)('better-sqlite3') as new (file: string, options: { readonly: boolean; fileMustExist: boolean }) => SqliteFile;
    return new Database(filename, { readonly: true, fileMustExist: true });
};

/**
 * Run by the version a rollback leaves (`version`, the one that migrated),
 * in its restore-only boot, before the Machine is switched to the previous
 * image: puts the database back as that image left it. The SQLite backup API
 * writes the copy into the database in one transaction, so a connection
 * already open sees it. Run again (a switch that failed and is retried), it
 * finds the database restored and answers `compatible`.
 */
export async function restoreDatabaseBeforeRollback(
    context: RollbackDatabaseContext & Pick<DatabaseSnapshotContext, 'now' | 'log'> & { open?: SqliteOpener },
): Promise<RollbackRestoreOutcome> {
    const log = context.log ?? (() => undefined);
    const state = await describeRollbackDatabase(context);
    const at = new Date((context.now ?? Date.now)()).toISOString();
    if (state.kind === 'compatible') {
        const snapshot = readPreMigrationSnapshot(context.dbFilename);
        // Only the running version's own record is settled: one the version rolled back to made stays its own.
        if (snapshot && snapshot.takenBy === context.version && !snapshot.restoredAt && !snapshot.settledAt) writeManifest(context.dbFilename, { ...snapshot, settledAt: at });
        return { status: 'compatible' };
    }
    if (state.kind === 'unknown') {
        const target = context.rollbackTo?.trim() || 'the previous version';
        return { status: 'refused', reason: `whether ${target} starts on the database ${context.version} leaves cannot be established (${state.reason})`, unknown: true };
    }
    const latest = [...state.migrations].sort().at(-1);
    if (state.kind === 'unavailable') {
        return { status: 'refused', reason: `${context.version} applied ${state.migrations.length} migration(s) (latest: ${latest}) and no copy of the database from before is on the volume` };
    }

    const snapshot = readPreMigrationSnapshot(context.dbFilename) as PreMigrationSnapshot & { file: string };
    const dir = databaseSnapshotDir(context.dbFilename);
    const source = path.join(dir, snapshot.file);
    // What the rolled-back version left is kept first, so nothing it wrote is lost for good:
    // the rollback was asked for on that promise, so without the copy nothing is overwritten.
    const kept = `${KEPT_PREFIX}${snapshot.id}.sqlite`;
    try {
        await copyDatabase(context.database, dir, kept);
    } catch (error) {
        const reason = `the database ${context.version} left could not be kept on the volume before restoring the copy from before it migrated (${error instanceof Error ? error.message : String(error)})`;
        log(`[update] ${reason}; the restore is refused and the database is unchanged.`);
        return { status: 'refused', reason, keepFailed: true };
    }
    try {
        removeOtherCopies(dir, KEPT_PREFIX, kept);
    } catch (error) {
        log(`[update] Older kept databases could not be removed (${error instanceof Error ? error.message : String(error)}).`);
    }
    const copy = (context.open ?? openReadonly)(source);
    try {
        await copy.backup(context.dbFilename);
    } finally {
        copy.close();
    }
    writeManifest(context.dbFilename, { ...snapshot, restoredAt: at });
    rmSync(source, { force: true });
    log(`[update] Restored the database as it was before ${context.version} migrated it (copy taken ${snapshot.takenAt}; it undoes ${state.migrations.length} migration(s), latest: ${latest}). `
        + `The database ${context.version} left is kept at ${path.join(dir, kept)}.`);
    return { status: 'restored', snapshot, undone: state.migrations, kept: path.join(dir, kept) };
}
