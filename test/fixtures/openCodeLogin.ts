import { createRequire } from 'node:module';

type Db = {
    exec(sql: string): void;
    prepare(sql: string): { all(): unknown[]; run(...args: unknown[]): unknown };
    serialize(): Buffer;
    close(): void;
};
const Database = createRequire(import.meta.url)('better-sqlite3') as new (source: string | Buffer) => Db;

/** Synthetic OpenCode 2 data, following the same columns as the Python entrypoint fixture. */
export function loginDatabase(provider = 'example', options: { empty?: boolean; legacy?: boolean; value?: string; extraSql?: string } = {}): Buffer {
    const db = new Database(':memory:');
    try {
        db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)');
        if (options.legacy) db.exec('CREATE TABLE session (id TEXT PRIMARY KEY); CREATE TABLE data_migration (name TEXT PRIMARY KEY)');
        else db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY)');
        if (!options.empty) {
            db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, 1, 1000, 1000)')
                .run('row-' + provider, provider, provider, options.value ?? JSON.stringify({ type: 'api', key: 'example-fixture' }));
        }
        if (options.extraSql) db.exec(options.extraSql);
        return db.serialize();
    } finally { db.close(); }
}

export function readLoginDatabase(input: Buffer, query: string): unknown[] {
    const db = new Database(input);
    try { return db.prepare(query).all(); } finally { db.close(); }
}


/** Hold a normal writer connection so the WAL and its shared index remain available. */
export function openHistoryInWal(file: string): () => void {
    const db = new Database(file);
    try {
        db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS fixture_history (id INTEGER); INSERT INTO fixture_history VALUES (1)');
        return () => db.close();
    } catch (error) {
        db.close();
        throw error;
    }
}

export function largeLegacyLoginDatabase(): Buffer {
    return loginDatabase('example', {
        empty: true, legacy: true, extraSql: 'CREATE TABLE history (body BLOB); INSERT INTO history VALUES (zeroblob(1200000))',
    });
}


/** Ordinary logout against an isolated synthetic OpenCode 2 snapshot. */
export function clearFixtureLoginRows(file: string): void {
    const db = new Database(file);
    try { db.exec('DELETE FROM credential'); }
    finally { db.close(); }
}
