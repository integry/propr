import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import knex, { type Knex } from 'knex';
import { PROPR_RESTORE_DATABASE_ENV, buildFlyMachineImageUpdate, buildFlyMachineRollback } from '@propr/shared';
import { applyDatabaseMigrations, assertDatabaseNotNewerThanCode, DatabaseNewerThanCodeError } from '../src/db/migrationGate.js';
import {
    DatabaseSnapshotError,
    databaseSnapshotDir,
    describeRollbackDatabase,
    readPreMigrationSnapshot,
    restoreDatabaseForRollback,
    snapshotDatabaseBeforeMigrations,
} from '../src/db/databaseSnapshot.js';

/**
 * #4118: an update whose new image migrated the database and then failed to
 * come up must be recoverable. Release A ships 001; release B adds 002 (a new
 * column). A rollback switches the Machine back to A's image; A must start.
 */

const roots: string[] = [];
const open: Knex[] = [];
after(async () => {
    await Promise.all(open.map(db => db.destroy().catch(() => undefined)));
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const FLY = { FLY_APP_NAME: 'my-propr' };
const A = '0.9.4';
const B = '0.10.0';

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'propr-db-snapshot-'));
    roots.push(root);
    const releaseA = join(root, 'release-a');
    const releaseB = join(root, 'release-b');
    mkdirSync(releaseA);
    mkdirSync(releaseB);
    const first = "exports.up = k => k.schema.createTable('items', t => { t.increments('id'); t.string('value'); });\nexports.down = k => k.schema.dropTable('items');\n";
    const second = "exports.up = k => k.schema.alterTable('items', t => { t.string('extra'); });\nexports.down = k => k.schema.alterTable('items', t => { t.dropColumn('extra'); });\n";
    for (const dir of [releaseA, releaseB]) writeFileSync(join(dir, '001_a.cjs'), first);
    writeFileSync(join(releaseB, '002_b.cjs'), second);
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const dbFilename = join(dataDir, 'propr.sqlite');
    /** One process of a release: its own connection pool on the volume's database, WAL as in production. */
    const boot = (directory: string): Knex => {
        const db = knex({
            client: 'better-sqlite3',
            connection: { filename: dbFilename },
            useNullAsDefault: true,
            migrations: { directory, tableName: 'knex_migrations', loadExtensions: ['.cjs'] },
            pool: { afterCreate: (conn: { pragma(sql: string): unknown }, done: (error: Error | null, conn: unknown) => void) => { conn.pragma('journal_mode = WAL'); done(null, conn); } },
        });
        open.push(db);
        return db;
    };
    return { releaseA, releaseB, dbFilename, boot };
}

/** A release's boot, as runMigrations does it: restore for a rollback, the gate, the copy, then migrations. */
async function startRelease(db: Knex, options: { directory: string; dbFilename: string; version: string; env: NodeJS.ProcessEnv }) {
    const context = { database: db, directory: options.directory, dbFilename: options.dbFilename, env: options.env, log: () => undefined };
    const restored = await restoreDatabaseForRollback(context);
    await assertDatabaseNotNewerThanCode(db, options.directory);
    const snapshot = await snapshotDatabaseBeforeMigrations({ ...context, version: options.version });
    await applyDatabaseMigrations(db);
    return { restored, snapshot };
}

const columns = async (db: Knex) => (await db.raw('PRAGMA table_info(items)') as Array<{ name: string }>).map(column => column.name);

/** The env a rollback's Machine config gives the ProPR container (dashboard launch: the top-level env). */
function rollbackEnv(restoreFrom: string | null): NodeJS.ProcessEnv {
    const machine = { id: 'm-1', config: { image: `docker.io/propr/app:${B}`, metadata: { 'propr-previous-image': `docker.io/propr/app:${A}` } } };
    const { body } = buildFlyMachineRollback(machine, { restoreDatabaseFrom: restoreFrom });
    return { ...FLY, ...(body.config.env as Record<string, string> | undefined) };
}

describe('database copy before migrations, restored by a rollback', () => {
    test('B migrates then fails: the image-only rollback cannot start A, the rollback with the restore request does', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1('items').insert({ value: 'written by A' });
        await a1.destroy();

        // The update: B copies the database, then migrates (and fails later in its startup).
        const b = f.boot(f.releaseB);
        const { snapshot } = await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        assert.equal(snapshot.status, 'taken');
        assert.deepEqual(await columns(b), ['id', 'value', 'extra']);
        await b('items').insert({ value: 'written by B', extra: 'x' });
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }),
            { kind: 'restore', snapshotTakenAt: (readPreMigrationSnapshot(f.dbFilename) as { takenAt: string }).takenAt, migrations: ['002_b.cjs'] });
        await b.destroy();

        // As reported: switching the image back alone leaves A refusing the database.
        const imageOnly = f.boot(f.releaseA);
        await assert.rejects(startRelease(imageOnly, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: rollbackEnv(null) }), DatabaseNewerThanCodeError);
        await imageOnly.destroy();

        // The rollback names the version it leaves; A restores B's copy before its gate, with a connection already open.
        const a2 = f.boot(f.releaseA);
        await a2.raw('SELECT 1');
        const env = rollbackEnv(B);
        assert.equal(env[PROPR_RESTORE_DATABASE_ENV], B);
        const { restored } = await startRelease(a2, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env });
        assert.equal(restored.status, 'restored');
        assert.deepEqual(await columns(a2), ['id', 'value']);
        assert.deepEqual(await a2('items').pluck('value'), ['written by A']);
        assert.deepEqual(await a2('knex_migrations').pluck('name'), ['001_a.cjs']);
        // What B left is kept beside it; the copy, now restored, is gone.
        const kept = (restored as { kept: string }).kept;
        assert.ok(kept && existsSync(kept));
        const keptDb = knex({ client: 'better-sqlite3', connection: { filename: kept }, useNullAsDefault: true });
        open.push(keptDb);
        assert.deepEqual(await keptDb('items').pluck('value'), ['written by A', 'written by B']);
        const manifest = readPreMigrationSnapshot(f.dbFilename);
        assert.ok(manifest?.restoredAt);
        assert.equal(existsSync(join(databaseSnapshotDir(f.dbFilename), manifest.file)), false);
        await a2('items').insert({ value: 'written by A again' });
        await a2.destroy();

        // The request stays in the Machine config: later boots of A do not restore again.
        const a3 = f.boot(f.releaseA);
        const again = await startRelease(a3, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env });
        assert.equal(again.restored.status, 'already_settled');
        assert.deepEqual(await a3('items').pluck('value'), ['written by A', 'written by A again']);
    });

    test('B failed before migrating: the rollback finds nothing to restore and keeps the database', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        assert.equal((await snapshotDatabaseBeforeMigrations({ database: b, directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY })).status, 'taken');
        await b.destroy();
        const a2 = f.boot(f.releaseA);
        await a2('items').insert({ value: 'kept' });
        const { restored } = await startRelease(a2, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: rollbackEnv(B) });
        assert.equal(restored.status, 'not_needed');
        assert.deepEqual(await a2('items').pluck('value'), ['kept']);
        assert.ok(readPreMigrationSnapshot(f.dbFilename)?.settledAt);
    });

    test('a boot of B after a partly applied migration keeps the copy from before the update', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        const first = await snapshotDatabaseBeforeMigrations({ database: b, directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        assert.equal(first.status, 'taken');
        // B stopped mid-way; its restart finds migrations still pending.
        const second = await snapshotDatabaseBeforeMigrations({ database: b, directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        assert.equal(second.status, 'kept');
        assert.equal((second as { snapshot: { id: string } }).snapshot.id, (first as { snapshot: { id: string } }).snapshot.id);
    });

    test('without the copy the migrations are not applied, so the previous image still starts', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        // The copy cannot be written (here: a file where its directory goes).
        writeFileSync(databaseSnapshotDir(f.dbFilename), 'not a directory');
        const b = f.boot(f.releaseB);
        await assert.rejects(startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY }), (error: Error) => {
            assert.ok(error instanceof DatabaseSnapshotError);
            assert.match(error.message, /could not be copied before applying 1 migration .*none was applied.*PROPR_UPDATE_DB_SNAPSHOT=off/s);
            return true;
        });
        assert.deepEqual(await b('knex_migrations').pluck('name'), ['001_a.cjs']);
        // Opting out migrates without it.
        await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: { ...FLY, PROPR_UPDATE_DB_SNAPSHOT: 'off' } });
        assert.deepEqual(await columns(b), ['id', 'value', 'extra']);
    });

    test('only Fly Machines copy, a new database is not copied, and a missing copy is reported, never guessed', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        const fresh = await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        assert.deepEqual(fresh.snapshot, { status: 'skipped', reason: 'new_database' });
        assert.deepEqual(await snapshotDatabaseBeforeMigrations({ database: a1, directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: {} }),
            { status: 'skipped', reason: 'not_fly' });
        assert.equal(existsSync(databaseSnapshotDir(f.dbFilename)), false);
        await a1.destroy();

        const b = f.boot(f.releaseB);
        await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        // A version that applied nothing at its boot has no copy of its own: a rollback from it needs none.
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: '0.10.1' }), { kind: 'compatible' });
        const dir = databaseSnapshotDir(f.dbFilename);
        for (const name of readdirSync(dir)) if (name.endsWith('.sqlite')) rmSync(join(dir, name));
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }), { kind: 'unavailable', migrations: ['002_b.cjs'] });
        await b.destroy();
        const a2 = f.boot(f.releaseA);
        const restore = await restoreDatabaseForRollback({ database: a2, directory: f.releaseA, dbFilename: f.dbFilename, env: rollbackEnv(B) });
        assert.equal(restore.status, 'no_snapshot');
        await assert.rejects(assertDatabaseNotNewerThanCode(a2, f.releaseA), DatabaseNewerThanCodeError);
    });

    test('an update never carries a restore request, so a later boot cannot restore an old copy', () => {
        const machine = { id: 'm-1', config: { image: `docker.io/propr/app:${A}`, env: { [PROPR_RESTORE_DATABASE_ENV]: B, KEEP: '1' } } };
        const { body } = buildFlyMachineImageUpdate(machine, `docker.io/propr/app:${B}`);
        assert.deepEqual(body.config.env, { KEEP: '1' });
    });
});
