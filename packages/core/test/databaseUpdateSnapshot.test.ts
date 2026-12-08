import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import knex, { type Knex } from 'knex';
import { applyDatabaseMigrations, assertDatabaseNotNewerThanCode, DatabaseNewerThanCodeError } from '../src/db/migrationGate.js';
import {
    DatabaseSnapshotError,
    databaseSnapshotDir,
    describeRollbackDatabase,
    readPreMigrationSnapshot,
    restoreDatabaseBeforeRollback,
    snapshotDatabaseBeforeMigrations,
} from '../src/db/databaseSnapshot.js';
import { legacyReleaseMigrations } from '../src/db/legacyReleaseMigrations.js';

/**
 * #4118: an update whose new image migrated the database and then failed to
 * come up must be recoverable. Release A ships 001; release B adds 002 (a new
 * column). A rollback switches the Machine back to A's image; A must start,
 * and A may be an image published before any of this existed: its boot has
 * no restore step, only the migration gate. B restores the database in its
 * restore-only boot before the switch.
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
            migrations: { directory, tableName: 'knex_migrations', loadExtensions: ['.cjs', '.js'] },
            pool: { afterCreate: (conn: { pragma(sql: string): unknown }, done: (error: Error | null, conn: unknown) => void) => { conn.pragma('journal_mode = WAL'); done(null, conn); } },
        });
        open.push(db);
        return db;
    };
    return { releaseA, releaseB, dbFilename, boot };
}

const NOOP_MIGRATION = 'exports.up = () => Promise.resolve();\nexports.down = () => Promise.resolve();\n';
/** A release not tagged in this repository, so listed nowhere: what it ships is not known. */
const UNLISTED = '0.8.4';
/** B's own migration, after everything 0.9.4 ships. */
const B_MIGRATION = '20261208000000_b.js';

/**
 * Like {@link fixture}, but A is the real 0.9.4, a release published before
 * releases recorded their migrations: its directory has the migrations its
 * release tag ships (the first creates `items`, the rest do nothing). B ships
 * those and adds a column; B2 also adds one that fails as it applies.
 */
function legacyFixture() {
    const f = fixture();
    const shipped = legacyReleaseMigrations(A);
    assert.ok(shipped && shipped.length > 100, '0.9.4 is a listed release');
    const releaseA = join(f.releaseA, '..', 'release-legacy-a');
    const releaseB = join(f.releaseA, '..', 'release-legacy-b');
    const releaseB2 = join(f.releaseA, '..', 'release-legacy-b2');
    for (const dir of [releaseA, releaseB, releaseB2]) {
        mkdirSync(dir);
        writeFileSync(join(dir, 'package.json'), '{ "type": "commonjs" }\n');
        shipped.forEach((name, index) => writeFileSync(join(dir, name), index === 0 ? readFileSync(join(f.releaseA, '001_a.cjs')) : NOOP_MIGRATION));
    }
    for (const dir of [releaseB, releaseB2]) writeFileSync(join(dir, B_MIGRATION), readFileSync(join(f.releaseB, '002_b.cjs')));
    writeFileSync(join(releaseB2, '20261208000001_c.js'), "exports.up = () => Promise.reject(new Error('c failed'));\nexports.down = () => Promise.resolve();\nexports.config = { transaction: false };\n");
    return { ...f, releaseA, releaseB, releaseB2, shipped };
}

/** A release's boot, as runMigrations does it: the gate, the record (and copy), then migrations. */
async function startRelease(db: Knex, options: { directory: string; dbFilename: string; version: string; env: NodeJS.ProcessEnv }) {
    await assertDatabaseNotNewerThanCode(db, options.directory);
    const snapshot = await snapshotDatabaseBeforeMigrations({ database: db, directory: options.directory, dbFilename: options.dbFilename, version: options.version, env: options.env, log: () => undefined });
    await applyDatabaseMigrations(db);
    return { snapshot };
}

/** The boot of a release published before rollbacks restored anything: the migration gate and migrations, nothing else. */
async function startLegacyRelease(db: Knex, directory: string) {
    await assertDatabaseNotNewerThanCode(db, directory);
    await applyDatabaseMigrations(db);
}

const columns = async (db: Knex) => (await db.raw('PRAGMA table_info(items)') as Array<{ name: string }>).map(column => column.name);

describe('database copy before migrations, restored by the version a rollback leaves', () => {
    test('B migrates then fails: B restores the copy in its restore-only boot, and a legacy A (no restore step) then starts', async () => {
        const f = fixture();
        // A predates all of this: it records nothing and copies nothing.
        const a1 = f.boot(f.releaseA);
        await startLegacyRelease(a1, f.releaseA);
        await a1('items').insert({ value: 'written by A' });
        await a1.destroy();

        // The update: B records what the database had, copies it, then migrates (and fails later in its startup).
        const b = f.boot(f.releaseB);
        const { snapshot } = await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        assert.equal(snapshot.status, 'taken');
        assert.deepEqual(await columns(b), ['id', 'value', 'extra']);
        await b('items').insert({ value: 'written by B', extra: 'x' });
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }),
            { kind: 'restore', snapshotTakenAt: (readPreMigrationSnapshot(f.dbFilename) as { takenAt: string }).takenAt, migrations: ['002_b.cjs'] });
        await b.destroy();

        // As reported: switching the image back alone leaves A refusing the database, and A has no way to restore it.
        const imageOnly = f.boot(f.releaseA);
        await assert.rejects(startLegacyRelease(imageOnly, f.releaseA), DatabaseNewerThanCodeError);
        await imageOnly.destroy();

        // The rollback's restore-only boot runs B's code: it restores the copy, with a connection already open.
        const restoreBoot = f.boot(f.releaseB);
        await restoreBoot.raw('SELECT 1');
        const restored = await restoreDatabaseBeforeRollback({ database: restoreBoot, dbFilename: f.dbFilename, version: B });
        assert.equal(restored.status, 'restored');
        assert.deepEqual((restored as { undone: string[] }).undone, ['002_b.cjs']);
        assert.deepEqual(await columns(restoreBoot), ['id', 'value']);
        // Run again (a switch that failed and is retried): the database is restored already, so nothing more happens.
        assert.deepEqual(await restoreDatabaseBeforeRollback({ database: restoreBoot, dbFilename: f.dbFilename, version: B }), { status: 'compatible' });
        await restoreBoot.destroy();

        // Then the switch: A boots with only what it always had.
        const a2 = f.boot(f.releaseA);
        await startLegacyRelease(a2, f.releaseA);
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
        assert.equal(existsSync(join(databaseSnapshotDir(f.dbFilename), manifest.file as string)), false);
    });

    test('B failed before migrating: the rollback finds nothing to restore and keeps the database', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        assert.equal((await snapshotDatabaseBeforeMigrations({ database: b, directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY })).status, 'taken');
        await b('items').insert({ value: 'kept' });
        assert.deepEqual(await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B }), { status: 'compatible' });
        assert.deepEqual(await b('items').pluck('value'), ['kept']);
        assert.ok(readPreMigrationSnapshot(f.dbFilename)?.settledAt);
        await b.destroy();
        const a2 = f.boot(f.releaseA);
        await startLegacyRelease(a2, f.releaseA);
        assert.deepEqual(await a2('items').pluck('value'), ['kept']);
    });

    test('a boot of B after a partly applied migration keeps the record and copy from before the update', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        const first = await snapshotDatabaseBeforeMigrations({ database: b, directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        assert.equal(first.status, 'taken');
        // B stopped mid-way (here: after its migrations); its restart keeps what it found the first time.
        await applyDatabaseMigrations(b);
        const second = await snapshotDatabaseBeforeMigrations({ database: b, directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        assert.equal(second.status, 'kept');
        assert.equal((second as { snapshot: { id: string } }).snapshot.id, (first as { snapshot: { id: string } }).snapshot.id);
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'restore');
    });

    test('without the copy the migrations are not applied, so the previous image still starts', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        // The copy cannot be written (here: a file where its directory goes).
        rmSync(databaseSnapshotDir(f.dbFilename), { recursive: true, force: true });
        writeFileSync(databaseSnapshotDir(f.dbFilename), 'not a directory');
        const b = f.boot(f.releaseB);
        await assert.rejects(startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY }), (error: Error) => {
            assert.ok(error instanceof DatabaseSnapshotError);
            assert.match(error.message, /could not be copied before applying 1 migration .*none was applied.*PROPR_UPDATE_DB_SNAPSHOT=off/s);
            return true;
        });
        assert.deepEqual(await b('knex_migrations').pluck('name'), ['001_a.cjs']);
        // Not even the record of the stop could be written here: a rollback from B stays refused as unknown.
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
    });

    test('only Fly Machines record anything; a version that applied nothing rolls back as it is', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        assert.deepEqual(await snapshotDatabaseBeforeMigrations({ database: a1, directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: {} }),
            { status: 'skipped', reason: 'not_fly' });
        assert.equal(existsSync(databaseSnapshotDir(f.dbFilename)), false);
        const fresh = await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        assert.equal(fresh.snapshot.status, 'recorded');
        assert.equal((fresh.snapshot as { reason: string }).reason, 'new_database');
        await a1.destroy();

        // 0.9.5 ships the same migrations as A: it records that it applied nothing, so a rollback from it needs no copy.
        const patch = f.boot(f.releaseA);
        const recorded = await startRelease(patch, { directory: f.releaseA, dbFilename: f.dbFilename, version: '0.9.5', env: FLY });
        assert.equal((recorded.snapshot as { reason: string }).reason, 'nothing_pending');
        assert.equal((recorded.snapshot as { snapshot: { file: string | null } }).snapshot.file, null);
        assert.deepEqual(await describeRollbackDatabase({ database: patch, dbFilename: f.dbFilename, version: '0.9.5' }), { kind: 'compatible' });
    });
});

describe('a rollback is never authorized without the record of what the running version applied (F21)', () => {
    async function migratedByB(env: NodeJS.ProcessEnv) {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1('items').insert({ value: 'written by A' });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        const { snapshot } = await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env });
        return { f, b, snapshot };
    }

    test('PROPR_UPDATE_DB_SNAPSHOT=off still records the migrations B applied: the rollback is refused, not allowed', async () => {
        const { f, b, snapshot } = await migratedByB({ ...FLY, PROPR_UPDATE_DB_SNAPSHOT: 'off' });
        assert.equal(snapshot.status, 'recorded');
        assert.equal((snapshot as { reason: string }).reason, 'disabled');
        assert.deepEqual(await columns(b), ['id', 'value', 'extra']);
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }), { kind: 'unavailable', migrations: ['002_b.cjs'] });
        const outcome = await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B });
        assert.equal(outcome.status, 'refused');
        assert.match((outcome as { reason: string }).reason, /applied 1 migration\(s\) \(latest: 002_b\.cjs\) and no copy/);
        assert.deepEqual(await columns(b), ['id', 'value', 'extra'], 'nothing was changed');
    });

    test('a deleted record makes the database unknown, never compatible', async () => {
        const { f, b } = await migratedByB(FLY);
        rmSync(databaseSnapshotDir(f.dbFilename), { recursive: true, force: true });
        const state = await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B });
        assert.equal(state.kind, 'unknown');
        assert.equal((await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B })).status, 'refused');
    });

    test('an unreadable record, or one another version left, makes the database unknown', async () => {
        const { f, b } = await migratedByB(FLY);
        const manifest = join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database.json');
        writeFileSync(manifest, '{ not json');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: '0.10.1' })).kind, 'unknown');
    });

    test('the database cannot be kept before the restore (F32): the restore is refused and nothing is overwritten', async () => {
        const { f, b } = await migratedByB(FLY);
        await b('items').insert({ value: 'written by B', extra: 'x' });
        const before = readPreMigrationSnapshot(f.dbFilename) as { id: string; file: string };
        // The kept copy cannot be written (here: a directory where its temporary file goes, as a full volume would fail it).
        mkdirSync(join(databaseSnapshotDir(f.dbFilename), `.rolled-back-database-${before.id}.sqlite.tmp`));
        let opened = 0;
        const outcome = await restoreDatabaseBeforeRollback({
            database: b, dbFilename: f.dbFilename, version: B,
            open: () => { opened++; return { backup: async () => assert.fail('the destructive restore ran'), close: () => undefined }; },
        });
        assert.equal(outcome.status, 'refused');
        assert.equal((outcome as { keepFailed?: boolean }).keepFailed, true);
        assert.match((outcome as { reason: string }).reason, /database 0\.10\.0 left could not be kept on the volume/);
        assert.equal(opened, 0, 'the copy from before the update was never opened to restore');
        assert.deepEqual(await columns(b), ['id', 'value', 'extra'], 'the database is unchanged');
        assert.deepEqual(await b('items').pluck('value'), ['written by A', 'written by B']);
        const after = readPreMigrationSnapshot(f.dbFilename);
        assert.equal(after?.restoredAt, undefined);
        assert.ok(existsSync(join(databaseSnapshotDir(f.dbFilename), before.file)), 'the copy from before stays for a later attempt');
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }),
            { kind: 'restore', snapshotTakenAt: (after as { takenAt: string }).takenAt, migrations: ['002_b.cjs'] });
    });

    test('a missing copy with its record kept is unavailable, and nothing is restored', async () => {
        const { f, b } = await migratedByB(FLY);
        const dir = databaseSnapshotDir(f.dbFilename);
        for (const name of readdirSync(dir)) if (name.endsWith('.sqlite')) rmSync(join(dir, name));
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }), { kind: 'unavailable', migrations: ['002_b.cjs'] });
        assert.equal((await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B })).status, 'refused');
    });
});

describe('a restart never turns lost evidence into a record that B applied nothing (F24)', () => {
    async function migratedByB() {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        return { f, b };
    }
    const restartB = (f: ReturnType<typeof fixture>, b: Knex) => startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });

    test('the copy deleted, then B restarts: its record is kept and the rollback stays unavailable', async () => {
        const { f, b } = await migratedByB();
        const dir = databaseSnapshotDir(f.dbFilename);
        for (const name of readdirSync(dir)) if (name.endsWith('.sqlite')) rmSync(join(dir, name));
        const before = readPreMigrationSnapshot(f.dbFilename);
        const { snapshot } = await restartB(f, b);
        assert.equal(snapshot.status, 'kept');
        assert.equal(readPreMigrationSnapshot(f.dbFilename)?.id, before?.id);
        assert.deepEqual(readPreMigrationSnapshot(f.dbFilename)?.migrations, ['001_a.cjs']);
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }), { kind: 'unavailable', migrations: ['002_b.cjs'] });
        assert.equal((await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B })).status, 'refused');
        assert.deepEqual(await columns(b), ['id', 'value', 'extra'], 'nothing was restored');
    });

    test('the record deleted (its copy left), then B restarts: unknown, also after another restart', async () => {
        const { f, b } = await migratedByB();
        rmSync(join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database.json'));
        const { snapshot } = await restartB(f, b);
        assert.equal(snapshot.status, 'recorded');
        assert.equal((snapshot as { reason: string }).reason, 'provenance_lost');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
        assert.equal((await restartB(f, b)).snapshot.status, 'kept');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
        assert.equal((await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B })).status, 'refused');
        assert.ok(readdirSync(databaseSnapshotDir(f.dbFilename)).some(name => name.endsWith('.sqlite')), 'the orphaned copy is left for a manual recovery');
    });

    test('the whole record directory deleted, then B restarts: unknown, never compatible', async () => {
        const { f, b } = await migratedByB();
        rmSync(databaseSnapshotDir(f.dbFilename), { recursive: true, force: true });
        await restartB(f, b);
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
    });

    test('an unreadable record, then B restarts: unknown', async () => {
        const { f, b } = await migratedByB();
        writeFileSync(join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database.json'), '{ not json');
        await restartB(f, b);
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
    });

    test('B migrates partway, loses its record, then restarts with migrations left: no copy of the half-migrated database is trusted', async () => {
        const { f, b } = await migratedByB();
        // As if B stopped before 002: the database as B's first boot left it, its record gone, its copy kept.
        await b.migrate.down();
        rmSync(join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database.json'));
        const { snapshot } = await restartB(f, b);
        assert.equal((snapshot as { reason: string }).reason, 'provenance_lost');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
    });

    test('the first update from a release that recorded nothing still takes its copy; one with nothing to apply is unknown', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startLegacyRelease(a1, f.releaseA);
        await a1.destroy();
        const patch = f.boot(f.releaseA);
        const recorded = await startRelease(patch, { directory: f.releaseA, dbFilename: f.dbFilename, version: '0.9.5', env: FLY });
        assert.equal((recorded.snapshot as { reason: string }).reason, 'provenance_lost');
        assert.equal((await describeRollbackDatabase({ database: patch, dbFilename: f.dbFilename, version: '0.9.5' })).kind, 'unknown');
        await patch.destroy();

        const g = fixture();
        const legacy = g.boot(g.releaseA);
        await startLegacyRelease(legacy, g.releaseA);
        await legacy.destroy();
        const b = g.boot(g.releaseB);
        assert.equal((await startRelease(b, { directory: g.releaseB, dbFilename: g.dbFilename, version: B, env: FLY })).snapshot.status, 'taken');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: g.dbFilename, version: B })).kind, 'restore');
    });
});

describe('a copy that failed leaves the record that B applied nothing, so a rollback from B switches back (F28)', () => {
    /** B's connection, whose copy fails (as on a full volume) while small files still get written. */
    const failingCopy = (db: Knex): Knex => new Proxy(db, {
        get(target, property, receiver) {
            if (property === 'raw') {
                return (sql: string, bindings: readonly string[]) => (/^VACUUM INTO/.test(sql)
                    ? Promise.reject(new Error('database or disk is full'))
                    : target.raw(sql, bindings as string[]));
            }
            return Reflect.get(target, property, receiver);
        },
    });

    for (const previous of ['a release that recorded nothing', 'a release that recorded its own boot'] as const) {
        test(`from ${previous}: the restore-only boot finds the database compatible and the previous image starts`, async () => {
            const f = fixture();
            const a1 = f.boot(f.releaseA);
            if (previous === 'a release that recorded nothing') await startLegacyRelease(a1, f.releaseA);
            else await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
            await a1('items').insert({ value: 'written by A' });
            await a1.destroy();

            const b = f.boot(f.releaseB);
            await assert.rejects(startRelease(failingCopy(b), { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY }), DatabaseSnapshotError);
            assert.deepEqual(await b('knex_migrations').pluck('name'), ['001_a.cjs']);
            const record = readPreMigrationSnapshot(f.dbFilename);
            assert.equal(record?.takenBy, B);
            assert.equal(record?.file, null);
            assert.match(record?.stoppedBeforeMigrating ?? '', /the copy failed: database or disk is full/);
            assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }), { kind: 'compatible' });
            assert.deepEqual(await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B }), { status: 'compatible' });
            await b.destroy();

            const a2 = f.boot(f.releaseA);
            await startLegacyRelease(a2, f.releaseA);
            assert.deepEqual(await a2('items').pluck('value'), ['written by A']);
        });
    }

    test('B restarts after the failed copy: the record of the stop is not kept, the copy is taken, and a rollback restores it', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startLegacyRelease(a1, f.releaseA);
        await a1.destroy();
        const b = f.boot(f.releaseB);
        await assert.rejects(startRelease(failingCopy(b), { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY }), DatabaseSnapshotError);
        const { snapshot } = await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        assert.equal(snapshot.status, 'taken');
        assert.equal(readPreMigrationSnapshot(f.dbFilename)?.stoppedBeforeMigrating, undefined);
        assert.deepEqual(await columns(b), ['id', 'value', 'extra']);
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'restore');
    });

    test('B restarts after the failed copy with copies turned off: migrations are recorded as applied without a copy (unavailable, not compatible)', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        await assert.rejects(startRelease(failingCopy(b), { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY }), DatabaseSnapshotError);
        await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: { ...FLY, PROPR_UPDATE_DB_SNAPSHOT: 'off' } });
        assert.deepEqual(await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B }), { kind: 'unavailable', migrations: ['002_b.cjs'] });
    });
});

describe('a new image that fails before it migrates rolls back without a restore (B1)', () => {
    /** B's boot fails before runMigrations (an import error, a launch stage): it records nothing and migrates nothing. */
    async function failedBeforeMigrating(previous: 'legacy' | 'recorded') {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        if (previous === 'legacy') await startLegacyRelease(a1, f.releaseA);
        else await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1('items').insert({ value: 'written by A' });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        return { f, b };
    }

    test('from a release that recorded its own boot: compatible, and A starts', async () => {
            const { f, b } = await failedBeforeMigrating('recorded');
            const context = { database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A };
            assert.deepEqual(await describeRollbackDatabase(context), { kind: 'compatible' });
            const before = readPreMigrationSnapshot(f.dbFilename);
            assert.deepEqual(await restoreDatabaseBeforeRollback(context), { status: 'compatible' });
            // A's own record is A's: the rollback from B does not mark it settled.
            assert.deepEqual(readPreMigrationSnapshot(f.dbFilename), before);
            await b.destroy();
            const a2 = f.boot(f.releaseA);
            await startLegacyRelease(a2, f.releaseA);
            assert.deepEqual(await a2('items').pluck('value'), ['written by A']);
    });

    test('from a release that recorded nothing: compatible against the migrations its release ships, and A starts (F34)', async () => {
        const f = legacyFixture();
        const a1 = f.boot(f.releaseA);
        await startLegacyRelease(a1, f.releaseA);
        await a1('items').insert({ value: 'written by A' });
        await a1.destroy();
        // B fails before runMigrations: no record, no inventory, no copy on the volume.
        const b = f.boot(f.releaseB);
        assert.equal(existsSync(databaseSnapshotDir(f.dbFilename)), false, 'nothing on the volume says what A ships');
        const context = { database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A };
        assert.deepEqual(await describeRollbackDatabase(context), { kind: 'compatible' });
        assert.deepEqual(await restoreDatabaseBeforeRollback(context), { status: 'compatible' });
        assert.deepEqual([...await b('knex_migrations').pluck('name')].sort(), f.shipped, 'nothing was changed');
        await b.destroy();
        const a2 = f.boot(f.releaseA);
        await startLegacyRelease(a2, f.releaseA);
        assert.deepEqual(await a2('items').pluck('value'), ['written by A']);
    });

    test('from a release that recorded nothing and is listed nowhere: the migrations it ships are not known, so it stays unknown', async () => {
        const { f, b } = await failedBeforeMigrating('legacy');
        const context = { database: b, dbFilename: f.dbFilename, version: B, rollbackTo: UNLISTED };
        const state = await describeRollbackDatabase(context);
        assert.equal(state.kind, 'unknown');
        assert.match((state as { reason: string }).reason, /no record of the migrations 0\.8\.4, the version rolled back to, ships/);
        assert.equal((await restoreDatabaseBeforeRollback(context)).status, 'refused');
        assert.deepEqual(await b('knex_migrations').pluck('name'), ['001_a.cjs'], 'nothing was changed');
    });

    test('from a listed release, with migrations its release does not ship: unknown, and nothing is changed', async () => {
        // The database has 001_a.cjs, which 0.9.4 does not ship: it is not the database 0.9.4 left.
        const { f, b } = await failedBeforeMigrating('legacy');
        const context = { database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A };
        const state = await describeRollbackDatabase(context);
        assert.equal(state.kind, 'unknown');
        assert.match((state as { reason: string }).reason, /1 migration\(s\) 0\.9\.4 does not ship \(latest: 001_a\.cjs\)/);
        assert.equal((await restoreDatabaseBeforeRollback(context)).status, 'refused');
        assert.deepEqual(await b('knex_migrations').pluck('name'), ['001_a.cjs']);
    });

    test('without the version rolled back to, or to a third version, it stays unknown', async () => {
        const { f, b } = await failedBeforeMigrating('recorded');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B })).kind, 'unknown');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B, rollbackTo: '0.9.3' })).kind, 'unknown');
    });

    test('migrations beyond the set of the version rolled back to, with no record of B: unknown, and the restore is refused', async () => {
        const { f, b } = await failedBeforeMigrating('recorded');
        await applyDatabaseMigrations(b);
        const outcome = await restoreDatabaseBeforeRollback({ database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A });
        assert.equal(outcome.status, 'refused');
        assert.equal((outcome as { unknown?: boolean }).unknown, true);
        assert.match((outcome as { reason: string }).reason, /1 migration\(s\) 0\.9\.4 does not ship \(latest: 002_b\.cjs\)/);
    });

    test('no record and nothing left for B to apply (it may have migrated and lost its record): unknown', async () => {
        const { f, b } = await failedBeforeMigrating('legacy');
        await applyDatabaseMigrations(b);
        const state = await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A });
        assert.equal(state.kind, 'unknown');
    });

    test('a copy on the volume without its record: unknown', async () => {
        const { f, b } = await failedBeforeMigrating('legacy');
        mkdirSync(databaseSnapshotDir(f.dbFilename), { recursive: true });
        writeFileSync(join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database-abc.sqlite'), '');
        assert.equal((await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A })).kind, 'unknown');
    });
});

describe('a rollback without the running version\'s record is judged against the migrations of the version rolled back to (F33)', () => {
    /** Release B2 ships 001, 002 and 003; 003 fails as it applies, after 002 was applied. */
    function partialFixture() {
        const f = fixture();
        const releaseB2 = join(f.releaseB, '..', 'release-b2');
        mkdirSync(releaseB2);
        for (const name of ['001_a.cjs', '002_b.cjs']) writeFileSync(join(releaseB2, name), readFileSync(join(f.releaseB, name)));
        writeFileSync(join(releaseB2, '003_c.cjs'), "exports.up = () => Promise.reject(new Error('003 failed'));\nexports.down = () => Promise.resolve();\nexports.config = { transaction: false };\n");
        return { ...f, releaseB2 };
    }

    for (const previous of ['legacy', 'recorded'] as const) {
        test(`B applies 002, fails on 003, loses its record with copies off (from ${previous === 'legacy' ? 'a release that recorded nothing' : 'a release that recorded its own boot'}): unknown, never compatible`, async () => {
            const f = partialFixture();
            const a1 = f.boot(f.releaseA);
            if (previous === 'legacy') await startLegacyRelease(a1, f.releaseA);
            else await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
            await a1.destroy();

            const b = f.boot(f.releaseB2);
            const off = { ...FLY, PROPR_UPDATE_DB_SNAPSHOT: 'off' };
            await assert.rejects(startRelease(b, { directory: f.releaseB2, dbFilename: f.dbFilename, version: B, env: off }), /003 failed/);
            assert.deepEqual(await b('knex_migrations').pluck('name'), ['001_a.cjs', '002_b.cjs'], '002 applied, 003 still pending');
            assert.deepEqual(readdirSync(databaseSnapshotDir(f.dbFilename)).filter(name => name.endsWith('.sqlite')), [], 'no copy (copies off)');
            rmSync(join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database.json'));

            const context = { database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A };
            assert.equal((await describeRollbackDatabase(context)).kind, 'unknown');
            const outcome = await restoreDatabaseBeforeRollback(context);
            assert.equal(outcome.status, 'refused');
            assert.equal((outcome as { unknown?: boolean }).unknown, true);

            // B restarts (as Fly restarts a failed Machine): its earlier boot is on the volume, so no new baseline is trusted.
            await assert.rejects(startRelease(b, { directory: f.releaseB2, dbFilename: f.dbFilename, version: B, env: off }), /003 failed/);
            assert.match(readPreMigrationSnapshot(f.dbFilename)?.baselineUnknown ?? '', /0\.10\.0 started here before/);
            assert.equal((await describeRollbackDatabase(context)).kind, 'unknown');
            assert.equal((await restoreDatabaseBeforeRollback(context)).status, 'refused');
            await b.destroy();

            // The refusal was right: A cannot start on this database.
            const a2 = f.boot(f.releaseA);
            await assert.rejects(assertDatabaseNotNewerThanCode(a2, f.releaseA), DatabaseNewerThanCodeError);
        });
    }

    test('B applies its migration, fails on the next and loses its record, from a listed release that recorded nothing: unknown, never compatible (F34)', async () => {
        const f = legacyFixture();
        const a1 = f.boot(f.releaseA);
        await startLegacyRelease(a1, f.releaseA);
        await a1.destroy();

        const b = f.boot(f.releaseB2);
        const off = { ...FLY, PROPR_UPDATE_DB_SNAPSHOT: 'off' };
        await assert.rejects(startRelease(b, { directory: f.releaseB2, dbFilename: f.dbFilename, version: B, env: off }), /c failed/);
        assert.ok((await b('knex_migrations').pluck('name')).includes(B_MIGRATION), 'B applied its first migration');
        rmSync(databaseSnapshotDir(f.dbFilename), { recursive: true });

        const context = { database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A };
        const state = await describeRollbackDatabase(context);
        assert.equal(state.kind, 'unknown');
        assert.match((state as { reason: string }).reason, /1 migration\(s\) 0\.9\.4 does not ship \(latest: 20261208000000_b\.js\)/);
        const outcome = await restoreDatabaseBeforeRollback(context);
        assert.equal(outcome.status, 'refused');
        assert.equal((outcome as { unknown?: boolean }).unknown, true);
        await b.destroy();

        // The refusal was right: A cannot start on this database.
        const a2 = f.boot(f.releaseA);
        await assert.rejects(assertDatabaseNotNewerThanCode(a2, f.releaseA), DatabaseNewerThanCodeError);
    });

    test('a release with the same migrations fails before migrating: compatible only when what the version rolled back to ships is known', async () => {
        // A recorded its boot; its record is then lost, its inventory kept.
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1('items').insert({ value: 'written by A' });
        await a1.destroy();
        rmSync(join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database.json'));
        const patch = f.boot(f.releaseA);
        const context = { database: patch, dbFilename: f.dbFilename, version: '0.9.5', rollbackTo: A };
        assert.deepEqual(await describeRollbackDatabase(context), { kind: 'compatible' });
        assert.deepEqual(await restoreDatabaseBeforeRollback(context), { status: 'compatible' });
        await patch.destroy();
        const a2 = f.boot(f.releaseA);
        await startLegacyRelease(a2, f.releaseA);
        assert.deepEqual(await a2('items').pluck('value'), ['written by A']);

        // A predates the records and is listed nowhere: nothing says which migrations it ships, so the rollback is refused.
        const g = fixture();
        const legacy = g.boot(g.releaseA);
        await startLegacyRelease(legacy, g.releaseA);
        await legacy.destroy();
        const patch2 = g.boot(g.releaseA);
        const legacyContext = { database: patch2, dbFilename: g.dbFilename, version: '0.9.5', rollbackTo: UNLISTED };
        assert.equal((await describeRollbackDatabase(legacyContext)).kind, 'unknown');
        assert.equal((await restoreDatabaseBeforeRollback(legacyContext)).status, 'refused');
        assert.deepEqual(await patch2('knex_migrations').pluck('name'), ['001_a.cjs'], 'nothing was changed');
    });

    test('the record lost, past migrations the version rolled back to ships by its inventory: unknown', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        await applyDatabaseMigrations(b);
        rmSync(join(databaseSnapshotDir(f.dbFilename), 'pre-migration-database.json'));
        const state = await describeRollbackDatabase({ database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A });
        assert.equal(state.kind, 'unknown');
        assert.match((state as { reason: string }).reason, /1 migration\(s\) 0\.9\.4 does not ship \(latest: 002_b\.cjs\)/);
    });
});

describe('a rollback from a version with its own record is judged against the version rolled back to (F36, F37)', () => {
    test('a patch release with the same migrations over a release that recorded nothing: compatible, though its own baseline is unknown (F36)', async () => {
        const f = legacyFixture();
        const a1 = f.boot(f.releaseA);
        await startLegacyRelease(a1, f.releaseA);
        await a1('items').insert({ value: 'written by A' });
        await a1.destroy();

        // 0.9.5 ships exactly what 0.9.4 ships: nothing to apply, no record before it, so it cannot tell what it applied.
        const patch = f.boot(f.releaseA);
        const started = await startRelease(patch, { directory: f.releaseA, dbFilename: f.dbFilename, version: '0.9.5', env: FLY });
        assert.equal((started.snapshot as { reason: string }).reason, 'provenance_lost');
        assert.ok(readPreMigrationSnapshot(f.dbFilename)?.baselineUnknown);

        // Without the version rolled back to, the record alone decides: unknown.
        assert.equal((await describeRollbackDatabase({ database: patch, dbFilename: f.dbFilename, version: '0.9.5' })).kind, 'unknown');
        // 0.9.4 ships every migration the database has: it starts on it as it is.
        const context = { database: patch, dbFilename: f.dbFilename, version: '0.9.5', rollbackTo: A };
        assert.deepEqual(await describeRollbackDatabase(context), { kind: 'compatible' });
        assert.deepEqual(await restoreDatabaseBeforeRollback(context), { status: 'compatible' });
        // To a version whose migrations are not known, compatibility cannot be established: still refused.
        assert.equal((await describeRollbackDatabase({ ...context, rollbackTo: UNLISTED })).kind, 'unknown');
        await patch.destroy();

        const a2 = f.boot(f.releaseA);
        await startLegacyRelease(a2, f.releaseA);
        assert.deepEqual(await a2('items').pluck('value'), ['written by A']);
    });

    test('the unknown baseline with migrations the version rolled back to does not ship: still refused (F36)', async () => {
        const f = legacyFixture();
        const a1 = f.boot(f.releaseA);
        await startLegacyRelease(a1, f.releaseA);
        await a1.destroy();
        // B migrated with nothing recorded (a release before the records), then a patch of B boots: nothing pending.
        const b = f.boot(f.releaseB);
        await startLegacyRelease(b, f.releaseB);
        await b.destroy();
        const patch = f.boot(f.releaseB);
        await startRelease(patch, { directory: f.releaseB, dbFilename: f.dbFilename, version: '0.10.1', env: FLY });
        assert.ok(readPreMigrationSnapshot(f.dbFilename)?.baselineUnknown);
        const context = { database: patch, dbFilename: f.dbFilename, version: '0.10.1', rollbackTo: A };
        assert.equal((await describeRollbackDatabase(context)).kind, 'unknown');
        assert.equal((await restoreDatabaseBeforeRollback(context)).status, 'refused');
    });

    /**
     * B migrates A's database; a dashboard deploy on A's older pin is refused by the migration gate; the
     * administrator updates forward from A to C, which ships what B ships: C records B's schema as its baseline
     * and applies nothing, and records A as the image a rollback goes back to.
     */
    async function forwardFromRefusedPin() {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        await b.destroy();
        const a2 = f.boot(f.releaseA);
        await assert.rejects(startRelease(a2, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY }), DatabaseNewerThanCodeError);
        await a2.destroy();
        const c = f.boot(f.releaseB);
        const started = await startRelease(c, { directory: f.releaseB, dbFilename: f.dbFilename, version: '0.11.0', env: FLY });
        assert.equal((started.snapshot as { reason: string }).reason, 'nothing_pending');
        return { f, c };
    }

    test('C applied nothing, but the database has migrations A does not ship: refused, and nothing is switched (F37)', async () => {
        const { f, c } = await forwardFromRefusedPin();
        const context = { database: c, dbFilename: f.dbFilename, version: '0.11.0', rollbackTo: A };
        const state = await describeRollbackDatabase(context);
        assert.equal(state.kind, 'unknown');
        assert.match((state as { reason: string }).reason, /already had 1 migration\(s\) 0\.9\.4 does not ship when 0\.11\.0 started \(latest: 002_b\.cjs\)/);
        const outcome = await restoreDatabaseBeforeRollback(context);
        assert.equal(outcome.status, 'refused');
        assert.match((outcome as { reason: string }).reason, /whether 0\.9\.4 starts on the database 0\.11\.0 leaves cannot be established/);
        assert.equal(readPreMigrationSnapshot(f.dbFilename)?.settledAt, undefined, 'the record is not settled');
        await c.destroy();
        // The refusal was right: A cannot start on this database.
        const a3 = f.boot(f.releaseA);
        await assert.rejects(assertDatabaseNotNewerThanCode(a3, f.releaseA), DatabaseNewerThanCodeError);
    });

    test('a copy from before C migrated is not offered when the database it was taken of does not fit A (F37)', async () => {
        const f = fixture();
        const releaseC = join(f.releaseB, '..', 'release-c');
        mkdirSync(releaseC);
        for (const name of ['001_a.cjs', '002_b.cjs']) writeFileSync(join(releaseC, name), readFileSync(join(f.releaseB, name)));
        writeFileSync(join(releaseC, '003_c.cjs'), NOOP_MIGRATION);
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        await b.destroy();
        // C copies the database (with B's 002) and applies 003.
        const c = f.boot(releaseC);
        assert.equal((await startRelease(c, { directory: releaseC, dbFilename: f.dbFilename, version: '0.11.0', env: FLY })).snapshot.status, 'taken');
        const context = { database: c, dbFilename: f.dbFilename, version: '0.11.0', rollbackTo: A };
        const state = await describeRollbackDatabase(context);
        assert.equal(state.kind, 'unknown');
        assert.match((state as { reason: string }).reason, /neither switching back nor restoring the copy/);
        assert.equal((await restoreDatabaseBeforeRollback(context)).status, 'refused');
        assert.deepEqual(await c('knex_migrations').pluck('name'), ['001_a.cjs', '002_b.cjs', '003_c.cjs'], 'nothing was restored');
        // A rollback to B, which ships what the copy has, is offered the restore.
        assert.equal((await describeRollbackDatabase({ ...context, rollbackTo: B })).kind, 'restore');
    });

    test('the usual update from A to B still restores, and a restore run again finds it compatible', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const b = f.boot(f.releaseB);
        await startRelease(b, { directory: f.releaseB, dbFilename: f.dbFilename, version: B, env: FLY });
        const context = { database: b, dbFilename: f.dbFilename, version: B, rollbackTo: A };
        assert.equal((await describeRollbackDatabase(context)).kind, 'restore');
        assert.equal((await restoreDatabaseBeforeRollback(context)).status, 'restored');
        assert.deepEqual(await restoreDatabaseBeforeRollback(context), { status: 'compatible' });
    });

    test('with the version rolled back to recorded nowhere, its own record does not establish that it starts', async () => {
        const f = fixture();
        const a1 = f.boot(f.releaseA);
        await startRelease(a1, { directory: f.releaseA, dbFilename: f.dbFilename, version: A, env: FLY });
        await a1.destroy();
        const patch = f.boot(f.releaseA);
        await startRelease(patch, { directory: f.releaseA, dbFilename: f.dbFilename, version: '0.9.5', env: FLY });
        assert.deepEqual(await describeRollbackDatabase({ database: patch, dbFilename: f.dbFilename, version: '0.9.5' }), { kind: 'compatible' });
        assert.equal((await describeRollbackDatabase({ database: patch, dbFilename: f.dbFilename, version: '0.9.5', rollbackTo: UNLISTED })).kind, 'unknown');
    });
});
