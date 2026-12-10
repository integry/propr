import { proprRunningVersion } from '@propr/shared';
import { db } from './connection.js';
import { describeRollbackDatabase, restoreDatabaseBeforeRollback, type RollbackDatabaseState, type RollbackRestoreOutcome } from './databaseSnapshot.js';

/**
 * The Fly rollback's database checks (see databaseSnapshot.ts) on this
 * process's own database. Kept out of connection.ts, which tests replace
 * with a module of its own: these need only its `db`.
 */

/** The SQLite file `db` opens: its directory also holds the pre-migration copy. */
function databaseFilename(): string {
    const connection = (db.client as { config?: { connection?: unknown } }).config?.connection;
    const filename = connection && typeof connection === 'object' ? (connection as { filename?: unknown }).filename : undefined;
    if (typeof filename !== 'string' || !filename) throw new Error('The database is not a SQLite file');
    return filename;
}

/** What a Fly rollback from the running version (to `rollbackTo`, a version, when known) would do to this database. */
export function describeDatabaseForRollback(version: string = proprRunningVersion(), rollbackTo: string | null = null): Promise<RollbackDatabaseState> {
    return describeRollbackDatabase({ database: db, dbFilename: databaseFilename(), version, rollbackTo });
}

/** Run by a rollback's restore-only boot of the running version: puts the database back as the previous image (`rollbackTo`) left it. */
export function restoreDatabaseForRollbackFrom(
    version: string = proprRunningVersion(),
    log?: (message: string) => void,
    rollbackTo: string | null = null,
): Promise<RollbackRestoreOutcome> {
    return restoreDatabaseBeforeRollback({ database: db, dbFilename: databaseFilename(), version, rollbackTo, log });
}
