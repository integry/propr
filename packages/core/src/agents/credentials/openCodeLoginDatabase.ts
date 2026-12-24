import type { Stats } from 'node:fs';
import type { ProviderAccountFingerprint } from '../../services/providerAccountFingerprint.js';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { lstatInside } from './credentialStoreReads.js';
import { oauthRefreshFields } from './piCredentialRefresh.js';
import { OPENCODE_LOGIN_DATABASE_MAX_BYTES } from './providerManifests.js';

/**
 * The fields that hold the credential of each OpenCode authentication type
 * (`opencode auth login` writes `api` keys, `oauth` tokens and `wellknown`
 * key/token pairs). An entry is usable when one of them is a non-empty string.
 */
export const OPENCODE_CREDENTIAL_FIELDS: Record<string, readonly string[]> = {
    api: ['key'],
    oauth: ['refresh', 'access'],
    wellknown: ['key', 'token'],
};

/** The credential an OpenCode auth.json entry holds, or undefined when it holds none of its type's credential fields. */
export function openCodeEntrySecret(entry: unknown): string | undefined {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const record = entry as Record<string, unknown>;
    if (typeof record.type !== 'string') return undefined;
    const fields = Object.hasOwn(OPENCODE_CREDENTIAL_FIELDS, record.type) ? OPENCODE_CREDENTIAL_FIELDS[record.type] : [];
    for (const field of fields) {
        const value = record[field];
        if (typeof value === 'string' && value.trim()) return value;
    }
    return undefined;
}

// Only a row projection crosses from a returned database to the agent store.
// Never execute schema statements from a login, or open a host database for writing.
interface Sqlite {
    exec(sql: string): void;
    prepare(sql: string): { all(): unknown[]; get(): unknown; run(...args: unknown[]): unknown };
    serialize(): Buffer;
    close(): void;
}

type Row = {
    id: string; integration_id: string; label: string | null; value: string;
    connector_id: string | null; method_id: string | null; active: number | null;
    time_created: number; time_updated: number;
};

const columns = 'id, integration_id, label, value, connector_id, method_id, active, time_created, time_updated';
// Tag only ProPR-created login snapshots, never a user's OpenCode database.
const applicationId = 0x50525052;
const schema = [
    'CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)',
    'CREATE TABLE machine (id TEXT PRIMARY KEY)',
    'CREATE TABLE session_v2 (id TEXT PRIMARY KEY)',
];

function database(input?: Buffer): Sqlite {
    const Database = createRequire(import.meta.url)('better-sqlite3') as new (file: string | Buffer, options?: { readonly: boolean }) => Sqlite;
    return input ? new Database(input, { readonly: true }) : new Database(':memory:');
}

function validRow(row: Row): boolean {
    return typeof row.id === 'string' && !!row.id.trim() && typeof row.integration_id === 'string' && !!row.integration_id.trim()
        && [row.label, row.connector_id, row.method_id].every(value => value === null || typeof value === 'string')
        && [null, 0, 1].includes(row.active) && Number.isSafeInteger(row.time_created) && Number.isSafeInteger(row.time_updated)
        && typeof row.value === 'string' && !!openCodeEntrySecret(JSON.parse(row.value));
}

function hasOpenCode2Marker(names: readonly string[]): boolean {
    return names.includes('session_v2') || names.includes('machine');
}

function hasLegacySchema(names: readonly string[]): boolean {
    // Older builds precede data_migration; require their session schema, not
    // just a table called session in some database we do not recognize.
    return !hasOpenCode2Marker(names) && names.includes('session')
        && (names.includes('data_migration') || (!names.includes('credential') && names.includes('message') && names.includes('part')));
}

const sidecars = ['', '-wal', '-shm', '-journal'] as const;

function loginDatabaseFiles(root: string, relative: string): (Stats | undefined)[] | undefined {
    const files: (Stats | undefined)[] = [];
    for (const suffix of sidecars) {
        const stat = lstatInside(root, relative + suffix);
        if (stat === 'symlink' || (stat && !stat.isFile())) return;
        files.push(stat);
    }
    return files;
}

function sameDatabaseFiles(before: (Stats | undefined)[], after: (Stats | undefined)[]): boolean {
    return before.every((stat, index) => {
        const current = after[index];
        if (!stat || !current) return stat === current;
        if (stat.dev !== current.dev || stat.ino !== current.ino || stat.size !== current.size) return false;
        // A read transaction can update shared-memory read marks. Actual
        // committed schema content lives in the database and WAL, not SHM.
        if (sidecars[index] === '-shm') return true;
        // As root, SQLite chowns the WAL or journal it opens, which changes only its ctime.
        return stat.mtimeMs === current.mtimeMs && (sidecars[index] !== '' || stat.ctimeMs === current.ctimeMs);
    });
}

/**
 * Classify a local history database by metadata only. The size limit still
 * applies to credential contents; a session database is never copied.
 */
export function isLegacyOpenCodeStoreFile(root: string, relative: string): boolean {
    let db: DatabaseSync | undefined;
    try {
        const before = loginDatabaseFiles(root, relative);
        if (!before?.[0]) return false;
        const [, wal, shm, journal] = before;
        // A live WAL must be read with its existing shared index. Opening a
        // partial pair could either miss current schema or create a sidecar.
        if (Boolean(wal) !== Boolean(shm)) return false;
        const uri = pathToFileURL(path.resolve(root, relative));
        uri.search = wal || journal ? 'mode=ro' : 'mode=ro&immutable=1';
        // Unlike the native buffer reader, node:sqlite accepts file URI flags.
        const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
        db = new DatabaseSync(uri.href, { readOnly: true });
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=0');
        const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
            AND name IN ('session','data_migration','message','part','credential','session_v2','machine')`).all();
        if (!hasLegacySchema(tables.map(row => String(row.name)))) return false;
        const after = loginDatabaseFiles(root, relative);
        // Keep the result only if the database and journal set stayed put. In
        // particular, a newly opened WAL invalidates an immutable read.
        return !!after && sameDatabaseFiles(before, after);
    } catch { return false; }
    finally { db?.close(); }
}

function inspect(input: Buffer, owned: boolean): Row[] | 'legacy' | undefined {
    if (!input.length || input.length > OPENCODE_LOGIN_DATABASE_MAX_BYTES) return;
    let db: Sqlite | undefined;
    try {
        db = database(input);
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
        const check = db.prepare('PRAGMA quick_check(1)').get() as { quick_check: string };
        if (check.quick_check !== 'ok') return;
        const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string; sql: string }[];
        const names = tables.map(row => row.name);
        if (!hasOpenCode2Marker(names)) {
            // 1.19.x also creates a credential table, but it uses auth.json.
            // Never guess legacy when a 2.x schema is empty, partial or unreadable.
            if (!owned && hasLegacySchema(names)) return 'legacy';
            return;
        }
        if (!names.includes('credential')) return;
        if (owned) {
            const tag = db.prepare('PRAGMA application_id').get() as { application_id: number };
            if (tag.application_id !== applicationId || tables.length !== schema.length || tables.some((row, i) => row.sql !== schema[i])) return;
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE type != 'table' AND sql IS NOT NULL LIMIT 1").get()) return;
            if (db.prepare('SELECT 1 FROM session_v2 UNION ALL SELECT 1 FROM machine LIMIT 1').get()) return;
        }
        const rows = db.prepare('SELECT ' + columns + ' FROM credential').all() as Row[];
        if (new Set(rows.map(row => row.id)).size !== rows.length) return;
        return rows.every(validRow) ? rows : undefined;
    } catch { return undefined; }
    finally { db?.close(); }
}

function snapshot(rows: Row[]): Buffer {
    const db = database();
    try {
        db.exec('PRAGMA application_id=' + applicationId);
        for (const sql of schema) db.exec(sql);
        const insert = db.prepare('INSERT INTO credential (' + columns + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const row of rows) {
            insert.run(row.id, row.integration_id, row.label, row.value, row.connector_id, row.method_id, row.active, row.time_created, row.time_updated);
        }
        return db.serialize();
    } finally { db.close(); }
}

export function isLegacyOpenCodeDatabase(input: Buffer): boolean {
    return inspect(input, false) === 'legacy';
}

function readRows(input: Buffer, owned: boolean): Row[] | undefined {
    const rows = inspect(input, owned);
    return Array.isArray(rows) ? rows : undefined;
}

export function openCodeLoginPresent(input?: Buffer): boolean {
    return !!input && !!readRows(input, false)?.some(row => row.active !== 0);
}

/** Apply a fresh interactive login to an empty store or an existing ProPR login snapshot, never a user database. */
export function mergeOpenCodeLogin(incoming: Buffer, current?: Buffer): Buffer {
    const rows = readRows(incoming, false)?.filter(row => row.active !== 0);
    if (!rows?.length) throw new Error('OpenCode returned no usable login. Complete provider sign-in and try again.');
    const previous = current ? readRows(current, true) : [];
    if (!previous) throw new Error('Existing OpenCode database left unchanged. Sign in locally with opencode auth login, or use a new managed agent.');
    const providers = new Set(rows.map(row => row.integration_id));
    const retained = previous.filter(row => !providers.has(row.integration_id));
    if (rows.some(row => retained.some(other => other.id === row.id))) throw new Error('OpenCode login identity conflict. Use a new managed agent.');
    return snapshot([...retained, ...rows]);
}

/** Only a digest of a uniquely selected active provider login, never rows, labels or secrets.
 * Null means a recognized store has no such provider; undefined means invalid or ambiguous. */
export function managedOpenCodeProviderCredentialContext(input: Buffer, provider: string, fingerprint: ProviderAccountFingerprint): { digest: string; configuration?: string } | null | undefined {
    const rows = readRows(input, true);
    if (!rows) return undefined;
    const matches = rows.filter(row => row.integration_id === provider && row.active !== 0);
    if (!matches.length) return null;
    const contexts = matches.map(row => {
        const entry = JSON.parse(row.value) as Record<string, unknown>, secret = openCodeEntrySecret(entry);
        if (!secret) return undefined;
        const ids = ['account_id', 'accountId', 'workspace_id', 'workspaceId'].flatMap(key => { const value = entry[key]; return typeof value === 'string' && value.trim() ? [value.trim()] : []; });
        return {
            digest: fingerprint('credential', secret),
            ...(ids.length ? { configuration: fingerprint('configuration', JSON.stringify(ids)) } : {}),
        };
    });
    if (contexts.some(value => !value)) return undefined;
    return new Set(contexts.map(value => JSON.stringify(value))).size === 1 ? contexts[0] : undefined;
}

export function isManagedOpenCodeLogin(input: Buffer): boolean {
    return !!readRows(input, true)?.some(row => row.active !== 0);
}

/** A run may rotate tokens of an existing login, not replace accounts or return a database wholesale. */
export function refreshOpenCodeLogin(current: Buffer, returned: Buffer): Buffer | undefined {
    const rows = readRows(current, true);
    const updates = readRows(returned, true);
    if (!rows || !updates) return;
    let changed = false;
    for (const row of rows) {
        const next = updates.find(candidate => candidate.id === row.id && candidate.integration_id === row.integration_id);
        if (!next || next.active === 0 || row.active === 0 || next.value === row.value) continue;
        const seeded = JSON.parse(row.value);
        const fields = oauthRefreshFields(seeded, JSON.parse(next.value), Date.now(), 'opencode');
        if (!fields) continue;
        row.value = JSON.stringify({ ...seeded, ...fields });
        row.time_updated = Math.max(row.time_updated, next.time_updated);
        changed = true;
    }
    return changed ? snapshot(rows) : undefined;
}
