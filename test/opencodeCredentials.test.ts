import { describe, test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EPOCH_MS_FORMAT, OVERSIZED_EXP_JWT, refreshCases, warnings } from './fixtures/oauthRefreshCases.js';

// Realistic OAuth expiries: n hours after a point just ahead of now, so a
// larger n is a later expiry and every one is in the future.
const EXPIRY_BASE = Date.now() + 60_000;
const expiresAt = (n: number): number => EXPIRY_BASE + n * 3_600_000;

const credentialsScript = path.join(process.cwd(), 'scripts/opencode-credentials.py');

// Mirrors the OpenCode 2 credential columns the script transfers.
const createCredentialTable = `
CREATE TABLE credential (
    id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT,
    method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER
)`;

// Schema markers the script classifies host databases by: 1.19.6 creates
// data_migration; 2.4.2 drops it and adds 2.x-only tables such as session_v2.
const opencode1Tables = 'CREATE TABLE data_migration (name TEXT PRIMARY KEY); CREATE TABLE session (id TEXT PRIMARY KEY)';
const opencode2Tables = 'CREATE TABLE migration (id TEXT PRIMARY KEY); CREATE TABLE session_v2 (id TEXT PRIMARY KEY); CREATE TABLE machine (id TEXT PRIMARY KEY)';

// -B: importing the helper (observeTempModes) must not leave scripts/__pycache__
// behind. -I ignores PYTHON* environment variables, so PYTHONDONTWRITEBYTECODE would not.
function runPython(args: string[]): string {
    return execFileSync('python3', ['-I', '-B', ...args], { encoding: 'utf8' });
}

function python(code: string, ...args: string[]): string {
    return runPython(['-c', code, ...args]);
}

function runSql(dbPath: string, sql: string): void {
    python('import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.executescript(sys.argv[2])', dbPath, sql);
}

function querySql(dbPath: string, sql: string): unknown[] {
    return JSON.parse(python('import json, sqlite3, sys\nprint(json.dumps(sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchall()))', dbPath, sql));
}

// The entrypoint's steps: `baseline` and `sync-from-stdin` run with the host
// store's directory pinned as fd 9 (root, before and after the task); `seed`
// and `export` run as node on the disposable database only. The baseline
// record stays in the entrypoint's shell between them.
function spawnPinned(sourceDb: string, script: string, args: string[], input?: string) {
    // Open the directory here and hand it to python3 as fd 9, without a shell.
    const dirFd = fs.openSync(path.dirname(sourceDb), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
        return spawnSync('python3', ['-I', '-B', script, ...args], {
            encoding: 'utf8',
            input,
            stdio: ['pipe', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', dirFd],
        });
    } finally {
        fs.closeSync(dirFd);
    }
}

function runPinned(sourceDb: string, script: string, args: string[], input?: string): string {
    const result = spawnPinned(sourceDb, script, args, input);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${path.basename(script)} ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
}

function withPinnedSource(sourceDb: string, args: string[], input?: string): string {
    return runPinned(sourceDb, credentialsScript, args, input);
}

const baselines = new Map<string, string>();
// What seed reports the run starts with; kept by the entrypoint with the baseline.
const importedRecords = new Map<string, string>();

/** seed: record the host baseline (root), then import it into the runtime (node). */
function seed(sourceDb: string, runtimeDb: string): string {
    const baseline = withPinnedSource(sourceDb, ['baseline']).trim();
    baselines.set(runtimeDb, baseline);
    importedRecords.set(runtimeDb, execFileSync('python3', ['-I', '-B', credentialsScript, 'seed', runtimeDb], { input: `${baseline}\n`, encoding: 'utf8' }).trim());
    return baseline;
}

/** sync: node exports the runtime rows, root writes them back against the baseline. */
function sync(sourceDb: string, runtimeDb: string, script = credentialsScript): void {
    const exported = runPython([credentialsScript, 'export', runtimeDb]).trim();
    runPinned(sourceDb, script, ['sync-from-stdin'], `${baselines.get(runtimeDb)}\n${importedRecords.get(runtimeDb)}\n${exported}\n`);
}

const runCredentialsSeed = seed;

/**
 * export while another connection (say a surviving task child) holds an
 * exclusive lock on the disposable database past SQLite's busy timeout.
 */
function exportWhileLocked(runtimeDb: string): { status: number; stdout: string; stderr: string } {
    return JSON.parse(python(`import json, sqlite3, subprocess, sys
lock = sqlite3.connect(sys.argv[2], isolation_level=None)
lock.execute("BEGIN EXCLUSIVE")
result = subprocess.run([sys.executable, "-I", "-B", sys.argv[1], "export", sys.argv[2]], capture_output=True, text=True)
print(json.dumps({"status": result.returncode, "stdout": result.stdout, "stderr": result.stderr}))`, credentialsScript, runtimeDb));
}

/** sync-from-stdin with EXPORTED as the third record, as the entrypoint pipes it. */
function syncExported(sourceDb: string, runtimeDb: string, exported: string) {
    return spawnPinned(sourceDb, credentialsScript, ['sync-from-stdin'], `${baselines.get(runtimeDb)}\n${importedRecords.get(runtimeDb)}\n${exported}\n`);
}

/**
 * A failed export is refused, never taken for an export without refreshes: the
 * nonzero exit is what makes the entrypoint warn that nothing was written back.
 */
function assertFailedExportRefused(sourceDb: string, runtimeDb: string): void {
    const exported = exportWhileLocked(runtimeDb);
    assert.notStrictEqual(exported.status, 0, `export of a locked database must fail: ${exported.stdout}`);
    assert.strictEqual(exported.stdout, '');
    assert.match(exported.stderr, /OpenCode credential transfer failed: database is locked/);
    for (const record of [exported.stdout.trim(), '{"rows":null}', '{}', '{"rows":[["id"]]}']) {
        const result = syncExported(sourceDb, runtimeDb, record);
        assert.strictEqual(result.status, 3, `record ${JSON.stringify(record)}: ${result.stderr}`);
        assert.match(result.stderr, /OpenCode credential transfer refused: (missing|invalid exported)/);
        assert.doesNotMatch(result.stderr, /Wrote refreshed/);
    }
    // A successful export without rows is still a successful sync that writes nothing.
    const empty = syncExported(sourceDb, runtimeDb, '{"rows":[]}');
    assert.strictEqual(empty.status, 0, empty.stderr);
    assert.strictEqual(empty.stderr, '');
}

function runCredentials(action: 'seed' | 'sync', sourceDb: string, runtimeDb: string): void {
    if (action === 'seed') seed(sourceDb, runtimeDb); else sync(sourceDb, runtimeDb);
}

describe('opencode-credentials.py', () => {
    // OpenCode 1.x host stores. 1.19.6 creates an empty credential table and never reads it.
    type HostShape = 'empty credential table' | 'auth.json only' | 'database without credential table';

    // What `opencode auth list --standalone` (2.4.2) imports from a v1 auth.json
    // into a fresh disposable database; row ids are random on every run.
    function importAuthJson(runtimeDb: string, authJson: string, run: number): void {
        const auth = JSON.parse(fs.readFileSync(authJson, 'utf8')) as Record<string, Record<string, unknown>>;
        const rows = Object.entries(auth).map(([integration, entry], index) => {
            const value = entry.type === 'oauth'
                ? { type: 'oauth', methodID: 'oauth', refresh: entry.refresh, access: entry.access, expires: entry.expires }
                : { type: 'key', key: entry.key };
            return `INSERT INTO credential VALUES ('cred-run${run}-${index}', '${integration}', 'imported', '${JSON.stringify(value)}', NULL, NULL, NULL, ${run}, ${run});`;
        });
        runSql(runtimeDb, `${createCredentialTable}; ${rows.join('\n')}`);
    }

    // Each later refresh moves the expiry forward, as a real one does.
    function refreshOpenAi(runtimeDb: string, refresh: string, expiry = 99): void {
        runSql(runtimeDb, `UPDATE credential SET time_updated=99,
            value='{"type":"oauth","methodID":"oauth","refresh":"${refresh}","access":"access-${refresh}","expires":${expiresAt(expiry)}}'
            WHERE integration_id='openai'`);
    }

    function withAuthJsonHost(shape: HostShape, run: (dirs: { sourceDb: string; runtimeDir: string; authJson: string }) => void): void {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-credentials-'));
        try {
            const sourceDir = path.join(dir, 'source');
            const runtimeDir = path.join(dir, 'runtime');
            fs.mkdirSync(sourceDir);
            fs.mkdirSync(runtimeDir);
            const sourceDb = path.join(sourceDir, 'opencode.db');
            const authJson = path.join(sourceDir, 'auth.json');
            fs.writeFileSync(authJson, JSON.stringify({
                openai: { type: 'oauth', refresh: 'refresh-1', access: 'access-1', expires: expiresAt(1), accountId: 'acct' },
                openrouter: { type: 'api', key: 'router-key' }
            }), { mode: 0o600 });
            // A pre-credential-table 1.x database: sessions only, no credential table.
            if (shape === 'database without credential table') runSql(sourceDb, 'CREATE TABLE session (id TEXT PRIMARY KEY)');
            // What 1.19.6 creates: its 1.x schema plus an empty credential table it never reads.
            if (shape === 'empty credential table') runSql(sourceDb, `${opencode1Tables}; ${createCredentialTable}`);
            run({ sourceDb, runtimeDir, authJson });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    // One container run: the entrypoint copies auth.json into the disposable
    // data dir, OpenCode imports it, then seed, the task, and sync.
    function containerRun(
        dirs: { sourceDb: string; runtimeDir: string; authJson: string },
        run: number,
        task: (runtimeDb: string) => void,
        sync: (sourceDb: string, runtimeDb: string) => void = (sourceDb, runtimeDb) => runCredentials('sync', sourceDb, runtimeDb)
    ): string {
        const runDir = path.join(dirs.runtimeDir, `run-${run}`);
        fs.mkdirSync(runDir);
        const runtimeDb = path.join(runDir, 'opencode.db');
        fs.copyFileSync(dirs.authJson, path.join(runDir, 'auth.json'));
        importAuthJson(runtimeDb, path.join(runDir, 'auth.json'), run);
        runCredentials('seed', dirs.sourceDb, runtimeDb);
        task(runtimeDb);
        sync(dirs.sourceDb, runtimeDb);
        return runtimeDb;
    }

    // A sync-from-stdin under the container umask (0022) that records the
    // temp file's mode whenever the script changes its mode or renames it.
    const observeTempModes = (log: string) => `
import json, os, runpy, stat, sys

os.umask(0o022)
script, log = ${JSON.stringify(credentialsScript)}, ${JSON.stringify(log)}
modes = []
def record(fd=None, name=None, dir_fd=None):
    path = os.readlink(f"/proc/self/fd/{fd}") if fd is not None else name
    if "propr-tmp" in os.fspath(path):
        modes.append(stat.S_IMODE((os.fstat(fd) if fd is not None else os.lstat(name, dir_fd=dir_fd)).st_mode))
real_fchmod, real_replace = os.fchmod, os.replace
def fchmod(fd, *args, **kwargs):
    record(fd=fd)
    return real_fchmod(fd, *args, **kwargs)
def replace(src, dst, *args, src_dir_fd=None, **kwargs):
    record(name=src, dir_fd=src_dir_fd)
    return real_replace(src, dst, *args, src_dir_fd=src_dir_fd, **kwargs)
os.fchmod, os.replace = fchmod, replace
sys.argv = [script, *sys.argv[1:]]
try:
    runpy.run_path(script, run_name="__main__")
finally:
    with open(log, "w") as handle:
        json.dump(modes, handle)
`;

    function hostSchema(sourceDb: string): unknown[] {
        return fs.existsSync(sourceDb) ? querySql(sourceDb, "SELECT name FROM sqlite_master ORDER BY name") : [];
    }

    function hostCredentialRows(sourceDb: string): unknown[] {
        const hasTable = fs.existsSync(sourceDb) && querySql(sourceDb, "SELECT 1 FROM sqlite_master WHERE name='credential'").length > 0;
        return hasTable ? querySql(sourceDb, 'SELECT * FROM credential') : [];
    }

    function seededOpenAiRefresh(runtimeDb: string): unknown[] {
        return querySql(runtimeDb, "SELECT json_extract(value, '$.refresh') FROM credential WHERE integration_id='openai'");
    }

    for (const shape of ['empty credential table', 'auth.json only', 'database without credential table'] as HostShape[]) {
        test(`writes OAuth refreshes back to auth.json for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                const schemaBefore = hostSchema(dirs.sourceDb);
                containerRun(dirs, 1, (runtimeDb) => refreshOpenAi(runtimeDb, 'refresh-2'));

                // The refresh reaches the host in the v1 format; other fields and entries are kept.
                assert.deepStrictEqual(JSON.parse(fs.readFileSync(dirs.authJson, 'utf8')), {
                    openai: { type: 'oauth', refresh: 'refresh-2', access: 'access-refresh-2', expires: expiresAt(99), accountId: 'acct' },
                    openrouter: { type: 'api', key: 'router-key' }
                });
                assert.strictEqual(fs.statSync(dirs.authJson).mode & 0o777, 0o600);
                assert.deepStrictEqual(fs.readdirSync(path.dirname(dirs.authJson)).filter((name) => name.includes('propr-tmp')), []);
                // The host database is untouched: none is created, and an empty
                // credential table stays empty (the 1.x CLI never reads it).
                assert.strictEqual(fs.existsSync(dirs.sourceDb), shape !== 'auth.json only');
                assert.deepStrictEqual(hostSchema(dirs.sourceDb), schemaBefore);
                assert.deepStrictEqual(hostCredentialRows(dirs.sourceDb), []);

                // The next run imports the refreshed token, and its refresh persists too.
                const next = containerRun(dirs, 2, (runtimeDb) => {
                    assert.deepStrictEqual(seededOpenAiRefresh(runtimeDb), [['refresh-2']]);
                    refreshOpenAi(runtimeDb, 'refresh-3', 100);
                });
                assert.ok(fs.existsSync(next));
                assert.strictEqual(JSON.parse(fs.readFileSync(dirs.authJson, 'utf8')).openai.refresh, 'refresh-3');
                assert.deepStrictEqual(hostCredentialRows(dirs.sourceDb), []);
            });
        });

        test(`refuses a failed export instead of reporting a sync for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                const authBefore = fs.readFileSync(dirs.authJson, 'utf8');
                containerRun(dirs, 1, (runtimeDb) => refreshOpenAi(runtimeDb, 'refresh-2'), assertFailedExportRefused);
                // The refresh is not written back, and the host keeps its file.
                assert.strictEqual(fs.readFileSync(dirs.authJson, 'utf8'), authBefore);
                assert.deepStrictEqual(hostCredentialRows(dirs.sourceDb), []);
            });
        });

        test(`uses a host login made between runs for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                containerRun(dirs, 1, (runtimeDb) => refreshOpenAi(runtimeDb, 'refresh-2'));

                // The 1.x host CLI logs in again; it only writes auth.json.
                const auth = JSON.parse(fs.readFileSync(dirs.authJson, 'utf8'));
                fs.writeFileSync(dirs.authJson, JSON.stringify({
                    ...auth,
                    openai: { type: 'oauth', refresh: 'host-login', access: 'host-access', expires: expiresAt(5) }
                }));

                containerRun(dirs, 2, (runtimeDb) => assert.deepStrictEqual(seededOpenAiRefresh(runtimeDb), [['host-login']]));
                assert.deepStrictEqual(hostCredentialRows(dirs.sourceDb), []);
            });
        });

        test(`does not write a login the task added for an imported integration over the host entry for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                const authBefore = fs.readFileSync(dirs.authJson, 'utf8');
                const runtimeDb = containerRun(dirs, 1, (db) => {
                    // The imported row stays as imported; the task signs in to
                    // another account of the same provider, which creates a new row.
                    runSql(db, `INSERT INTO credential VALUES ('task-login', 'openai', 'Other account',
                        '{"type":"oauth","methodID":"oauth","refresh":"other-refresh","access":"other-access","expires":${expiresAt(7)},"accountId":"other"}', NULL, NULL, NULL, 9, 9)`);
                });
                assert.deepStrictEqual(JSON.parse(importedRecords.get(runtimeDb)!).imported.map((row: string[]) => row[1]).sort(), ['openai', 'openrouter']);
                assert.strictEqual(fs.readFileSync(dirs.authJson, 'utf8'), authBefore);
            });
        });

        test(`writes back only the imported row's refresh when the task also adds a login for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                containerRun(dirs, 1, (db) => {
                    refreshOpenAi(db, 'refresh-2');
                    runSql(db, `INSERT INTO credential VALUES ('task-login', 'openai', 'Other account',
                        '{"type":"oauth","methodID":"oauth","refresh":"other-refresh","access":"other-access","expires":${expiresAt(7)}}', NULL, NULL, NULL, 9, 9)`);
                });
                assert.deepStrictEqual(JSON.parse(fs.readFileSync(dirs.authJson, 'utf8')).openai,
                    { type: 'oauth', refresh: 'refresh-2', access: 'access-refresh-2', expires: expiresAt(99), accountId: 'acct' });
            });
        });

        test(`ignores an imported row the task moved to another integration for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                const authBefore = fs.readFileSync(dirs.authJson, 'utf8');
                containerRun(dirs, 1, (db) => {
                    // The imported openrouter row now claims to be a refreshed openai login.
                    runSql(db, `UPDATE credential SET
                        value='{"type":"oauth","methodID":"oauth","refresh":"moved","access":"moved","expires":${expiresAt(7)}}'
                        WHERE integration_id='openrouter'; UPDATE credential SET integration_id='openai' WHERE integration_id='openrouter'`);
                });
                assert.strictEqual(fs.readFileSync(dirs.authJson, 'utf8'), authBefore);
            });
        });

        test(`never exposes refreshed tokens in a group- or world-readable temp file for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                const log = path.join(dirs.runtimeDir, 'temp-modes.json');
                const observer = path.join(dirs.runtimeDir, 'observe-temp-modes.py');
                fs.writeFileSync(observer, observeTempModes(log));
                containerRun(dirs, 1, (runtimeDb) => refreshOpenAi(runtimeDb, 'refresh-2'), (sourceDb, runtimeDb) => sync(sourceDb, runtimeDb, observer));
                const modes = JSON.parse(fs.readFileSync(log, 'utf8')) as number[];
                assert.ok(modes.length > 0, 'sync wrote auth.json through a temp file');
                for (const mode of modes) assert.strictEqual(mode & 0o077, 0, `temp file mode ${mode.toString(8)}`);
                assert.strictEqual(JSON.parse(fs.readFileSync(dirs.authJson, 'utf8')).openai.refresh, 'refresh-2');
                assert.strictEqual(fs.statSync(dirs.authJson).mode & 0o777, 0o600);
            });
        });

        test(`does not overwrite a host login made during the run for a host with ${shape}`, () => {
            withAuthJsonHost(shape, (dirs) => {
                const hostLogin = { type: 'oauth', refresh: 'host-login', access: 'host-access', expires: expiresAt(5) };
                containerRun(dirs, 1, (runtimeDb) => {
                    // The task refreshes while the host CLI logs in again.
                    refreshOpenAi(runtimeDb, 'refresh-2');
                    const auth = JSON.parse(fs.readFileSync(dirs.authJson, 'utf8'));
                    fs.writeFileSync(dirs.authJson, JSON.stringify({ ...auth, openai: hostLogin }));
                });
                assert.deepStrictEqual(JSON.parse(fs.readFileSync(dirs.authJson, 'utf8')), {
                    openai: hostLogin,
                    openrouter: { type: 'api', key: 'router-key' }
                });
                assert.deepStrictEqual(hostCredentialRows(dirs.sourceDb), []);

                // The next run uses the host login.
                containerRun(dirs, 2, (runtimeDb) => assert.deepStrictEqual(seededOpenAiRefresh(runtimeDb), [['host-login']]));
            });
        });
    }

    // OpenCode 2 credential values: JSON, OAuth or API key.
    const oauthValue = (refresh: string, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ type: 'oauth', methodID: 'oauth', refresh, access: `access-${refresh}`, expires: expiresAt(Number(refresh.replace(/\D/g, '')) || 1), ...extra });
    const TOKEN_1 = oauthValue('token-1', { accountId: 'acct' });
    const ROUTER_KEY = JSON.stringify({ type: 'api', key: 'router-key' });

    // An OpenCode 2 host: its credential table is the host store.
    function withDatabaseHost(run: (sourceDb: string, runtimeDb: string, authJson: string) => void): void {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-credentials-'));
        try {
            const sourceDb = path.join(dir, 'opencode.db');
            const runtimeDb = path.join(dir, 'runtime.db');
            const authJson = path.join(dir, 'auth.json');
            // A stale legacy auth.json the host imported long ago.
            fs.writeFileSync(authJson, JSON.stringify({ openai: { type: 'oauth', refresh: 'legacy', access: 'legacy', expires: expiresAt(1) } }));
            runSql(sourceDb, `${opencode2Tables}; ${createCredentialTable};
                INSERT INTO credential VALUES ('cred-openai', 'openai', 'OpenAI', '${TOKEN_1}', NULL, 'oauth', 1, 1, 1);
                INSERT INTO credential VALUES ('cred-router', 'openrouter', 'OpenRouter', '${ROUTER_KEY}', NULL, 'api', 1, 1, 1);`);
            // `opencode auth list --standalone` imported the stale auth.json.
            runSql(runtimeDb, `${createCredentialTable};
                INSERT INTO credential VALUES ('stale', 'openai', 'Stale', 'stale-token', NULL, 'oauth', 1, 1, 1);`);
            run(sourceDb, runtimeDb, authJson);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    describe('compact (after a remote login)', () => {
        function withLoginDatabase(fn: (dir: string, db: string) => void): void {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-compact-'));
            try {
                fn(dir, path.join(dir, 'opencode.db'));
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
        const compact = (db: string) => runPython([credentialsScript, 'compact', db]);

        test('keeps the credential rows and the OpenCode 2 markers, drops everything else, and baseline still reads it', () => {
            withLoginDatabase((dir, db) => {
                // A fresh OpenCode 2 database is mostly schema and other state.
                runSql(db, `PRAGMA journal_mode=WAL; ${createCredentialTable}; CREATE INDEX credential_integration ON credential (integration_id); ${opencode2Tables};
                    CREATE TABLE blob (id INTEGER PRIMARY KEY, data TEXT);
                    INSERT INTO credential VALUES ('cred-1', 'anthropic', 'Anthropic', '{"type":"key","key":"sk-test"}', NULL, 'key', 1, 1, 2);
                    INSERT INTO session_v2 VALUES ('s1'); INSERT INTO machine VALUES ('m1');
                    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
                    INSERT INTO blob (data) SELECT printf('%.4000c', 'x') || i FROM n;`);
                const before = fs.statSync(db).size + (fs.existsSync(`${db}-wal`) ? fs.statSync(`${db}-wal`).size : 0);
                compact(db);
                assert.ok(fs.statSync(db).size < before / 10, `${fs.statSync(db).size} vs ${before}`);
                assert.equal(fs.statSync(db).mode & 0o777, 0o600);
                assert.deepEqual(fs.readdirSync(dir), ['opencode.db']);
                assert.deepEqual(querySql(db, "SELECT name FROM sqlite_master WHERE type IN ('table','index') AND sql IS NOT NULL ORDER BY name"),
                    [['credential'], ['credential_integration'], ['machine'], ['session_v2']]);
                assert.deepEqual(querySql(db, 'SELECT * FROM credential'), [['cred-1', 'anthropic', 'Anthropic', '{"type":"key","key":"sk-test"}', null, 'key', 1, 1, 2]]);
                assert.deepEqual(querySql(db, 'SELECT count(*) FROM session_v2'), [[0]]);
                // The run side classifies it as an OpenCode 2 store and imports the row.
                const base = JSON.parse(withPinnedSource(db, ['baseline']));
                assert.equal(base.store, 'database');
                assert.deepEqual(base.rows.map((row: unknown[]) => row[0]), ['cred-1']);
            });
        });

        test('leaves a 1.x database and a missing database alone', () => {
            withLoginDatabase((dir, db) => {
                compact(db);
                assert.deepEqual(fs.readdirSync(dir), []);
                runSql(db, `${opencode1Tables}; ${createCredentialTable}`);
                const before = fs.readFileSync(db);
                compact(db);
                assert.ok(fs.readFileSync(db).equals(before));
            });
        });

        test('refuses a symlinked database', () => {
            withLoginDatabase((dir, db) => {
                const real = path.join(dir, 'real.db');
                runSql(real, `${createCredentialTable}; ${opencode2Tables}`);
                fs.symlinkSync(real, db);
                assert.throws(() => compact(db));
            });
        });
    });

    test('replaces runtime rows with the source rows when the source has OpenCode 2 credentials', () => {
        withDatabaseHost((sourceDb, runtimeDb) => {
            const baseline = JSON.parse(runCredentialsSeed(sourceDb, runtimeDb));

            assert.deepStrictEqual(
                querySql(runtimeDb, 'SELECT id, value FROM credential ORDER BY id'),
                [['cred-openai', TOKEN_1], ['cred-router', ROUTER_KEY]]
            );
            // The baseline stays with the entrypoint, not in the task-writable database.
            assert.strictEqual(baseline.store, 'database');
            assert.deepStrictEqual(baseline.rows.map((row: unknown[]) => [row[0], row[3]]).sort(), [['cred-openai', TOKEN_1], ['cred-router', ROUTER_KEY]]);
            assert.deepStrictEqual(querySql(runtimeDb, "SELECT name FROM sqlite_master WHERE name LIKE 'propr%'"), []);
        });
    });

    test('writes only the OAuth token fields back to a populated host credential table and leaves auth.json alone', () => {
        withDatabaseHost((sourceDb, runtimeDb, authJson) => {
            const authBefore = fs.readFileSync(authJson, 'utf8');
            runCredentials('seed', sourceDb, runtimeDb);
            // The refresh rotates the tokens; the task also tries to change other fields and an API key.
            runSql(runtimeDb, `UPDATE credential SET value='${oauthValue('token-2', { expires: expiresAt(2), methodID: 'task', extra: 'task' })}', time_updated=2 WHERE id='cred-openai';
                UPDATE credential SET value='${JSON.stringify({ type: 'api', key: 'task-key' })}' WHERE id='cred-router'`);
            runCredentials('sync', sourceDb, runtimeDb);

            const rows = querySql(sourceDb, 'SELECT id, value, time_updated FROM credential ORDER BY id') as [string, string, number][];
            assert.deepStrictEqual(rows.map(([id, value, time]) => [id, JSON.parse(value), time]), [
                ['cred-openai', { ...JSON.parse(TOKEN_1), refresh: 'token-2', access: 'access-token-2', expires: expiresAt(2) }, 2],
                ['cred-router', JSON.parse(ROUTER_KEY), 1],
            ]);
            assert.strictEqual(fs.readFileSync(authJson, 'utf8'), authBefore);
        });
    });

    test('ignores a runtime value that is not a valid OAuth refresh', () => {
        withDatabaseHost((sourceDb, runtimeDb) => {
            runCredentials('seed', sourceDb, runtimeDb);
            runSql(runtimeDb, `UPDATE credential SET value='${JSON.stringify({ type: 'oauth', refresh: 'token-2', access: 7, expires: expiresAt(2) })}', time_updated=2 WHERE id='cred-openai'`);
            runCredentials('sync', sourceDb, runtimeDb);
            assert.deepStrictEqual(querySql(sourceDb, "SELECT value FROM credential WHERE id='cred-openai'"), [[TOKEN_1]]);
        });
    });

    test('refuses a failed export instead of reporting a sync to a host credential table', () => {
        withDatabaseHost((sourceDb, runtimeDb) => {
            runCredentials('seed', sourceDb, runtimeDb);
            runSql(runtimeDb, `UPDATE credential SET value='${oauthValue('token-2')}', time_updated=2 WHERE id='cred-openai'`);
            assertFailedExportRefused(sourceDb, runtimeDb);
            assert.deepStrictEqual(querySql(sourceDb, "SELECT value, time_updated FROM credential WHERE id='cred-openai'"), [[TOKEN_1, 1]]);
            // Once the database is readable again, the same refresh is written back.
            runCredentials('sync', sourceDb, runtimeDb);
            assert.strictEqual(JSON.parse((querySql(sourceDb, "SELECT value FROM credential WHERE id='cred-openai'") as [string][])[0][0]).refresh, 'token-2');
        });
    });

    // The write-back accepts only a change that looks like a genuine OAuth
    // refresh (scripts/oauth_refresh_policy.py): the task can rewrite the
    // disposable credentials itself.
    describe('refresh acceptance', () => {
        const cases = refreshCases(EPOCH_MS_FORMAT);
        const seededValue = JSON.stringify({ type: 'oauth', methodID: 'oauth', ...cases.seeded, accountId: 'acct' });
        const setValue = (db: string, id: string, value: string) =>
            python('import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.execute("UPDATE credential SET value=?, time_updated=2 WHERE id=?", (sys.argv[3], sys.argv[2]))', db, id, value);
        const syncCapturing = (sourceDb: string, runtimeDb: string) => syncExported(sourceDb, runtimeDb, runPython([credentialsScript, 'export', runtimeDb]).trim());
        const hostValueOf = (sourceDb: string) => (querySql(sourceDb, "SELECT value FROM credential WHERE id='cred-openai'") as [string][])[0][0];

        test('accepts a genuine-looking refresh into a host credential table', () => {
            withDatabaseHost((sourceDb, runtimeDb) => {
                setValue(sourceDb, 'cred-openai', seededValue);
                runCredentials('seed', sourceDb, runtimeDb);
                setValue(runtimeDb, 'cred-openai', JSON.stringify({ ...JSON.parse(seededValue), ...cases.genuine }));
                const result = syncCapturing(sourceDb, runtimeDb);
                assert.strictEqual(result.status, 0, result.stderr);
                assert.deepStrictEqual(warnings(result.stderr), []);
                assert.deepStrictEqual(JSON.parse(hostValueOf(sourceDb)), { ...JSON.parse(seededValue), ...cases.genuine });
            });
        });

        for (const { name, entry, rule } of cases.refused) {
            test(`refuses a change where ${name}, keeps the host credential and warns once`, () => {
                withDatabaseHost((sourceDb, runtimeDb) => {
                    setValue(sourceDb, 'cred-openai', seededValue);
                    runCredentials('seed', sourceDb, runtimeDb);
                    setValue(runtimeDb, 'cred-openai', JSON.stringify({ type: 'oauth', methodID: 'oauth', ...entry, accountId: 'acct' }));
                    const result = syncCapturing(sourceDb, runtimeDb);
                    assert.strictEqual(result.status, 0, result.stderr);
                    assert.strictEqual(hostValueOf(sourceDb), seededValue, 'the host credential is unchanged');
                    const lines = warnings(result.stderr);
                    assert.strictEqual(lines.length, 1, result.stderr);
                    assert.match(lines[0], /^Warning: not writing OpenCode OAuth credentials back for openai: /);
                    assert.match(lines[0], rule);
                    assert.doesNotMatch(result.stderr, /Wrote refreshed/);
                });
            });
        }

        test('a JWT exp too large for a float is refused without aborting a genuine refresh of another integration', () => {
            withDatabaseHost((sourceDb, runtimeDb) => {
                const anthropicSeeded = oauthValue('token-1');
                runSql(sourceDb, `INSERT INTO credential VALUES ('cred-anthropic', 'anthropic', 'Anthropic', '${anthropicSeeded}', NULL, 'oauth', 1, 1, 1)`);
                setValue(sourceDb, 'cred-openai', seededValue);
                runCredentials('seed', sourceDb, runtimeDb);
                // Each row a refresh-shaped change; the malformed one sorts first.
                const anthropicRefreshed = oauthValue('token-2');
                setValue(runtimeDb, 'cred-anthropic', anthropicRefreshed);
                setValue(runtimeDb, 'cred-openai', JSON.stringify({ ...JSON.parse(seededValue), ...cases.genuine, access: OVERSIZED_EXP_JWT }));
                const result = syncCapturing(sourceDb, runtimeDb);
                assert.strictEqual(result.status, 0, result.stderr);
                assert.doesNotMatch(result.stderr, /OverflowError|Traceback/);
                const lines = warnings(result.stderr);
                assert.strictEqual(lines.length, 1, result.stderr);
                assert.match(lines[0], /^Warning: not writing OpenCode OAuth credentials back for openai: the JWT exp of access does not match expires/);
                assert.strictEqual(hostValueOf(sourceDb), seededValue, 'the malformed refresh is not written');
                const anthropicHost = (querySql(sourceDb, "SELECT value FROM credential WHERE id='cred-anthropic'") as [string][])[0][0];
                assert.deepStrictEqual(JSON.parse(anthropicHost), JSON.parse(anthropicRefreshed), 'the other integration\'s refresh is written');
            });
        });

        for (const genuine of [true, false]) {
            test(`${genuine ? 'accepts a genuine-looking refresh into' : 'refuses a forged refresh of'} a 1.x host's auth.json`, () => {
                withAuthJsonHost('auth.json only', (dirs) => {
                    const hostEntry = { type: 'oauth', ...cases.seeded, accountId: 'acct' };
                    fs.writeFileSync(dirs.authJson, JSON.stringify({ openai: hostEntry, openrouter: { type: 'api', key: 'router-key' } }));
                    const before = fs.readFileSync(dirs.authJson, 'utf8');
                    let result: ReturnType<typeof syncCapturing> | undefined;
                    const refreshed = genuine ? cases.genuine : cases.refused[2].entry;
                    containerRun(dirs, 1, (runtimeDb) => {
                        const row = (querySql(runtimeDb, "SELECT id, value FROM credential WHERE integration_id='openai'") as [string, string][])[0];
                        setValue(runtimeDb, row[0], JSON.stringify({ ...JSON.parse(row[1]), ...refreshed }));
                    }, (sourceDb, runtimeDb) => { result = syncCapturing(sourceDb, runtimeDb); });
                    const { status, stderr } = result!;
                    assert.strictEqual(status, 0, stderr);
                    if (genuine) {
                        assert.deepStrictEqual(warnings(stderr), []);
                        assert.deepStrictEqual(JSON.parse(fs.readFileSync(dirs.authJson, 'utf8')).openai, { ...hostEntry, ...cases.genuine });
                    } else {
                        assert.strictEqual(fs.readFileSync(dirs.authJson, 'utf8'), before);
                        assert.strictEqual(warnings(stderr).length, 1, stderr);
                        assert.match(stderr, /not writing OpenCode OAuth credentials back for openai: access did not change/);
                    }
                });
            });
        }
    });

    test('keeps a host credential replaced during the run', () => {
        withDatabaseHost((sourceDb, runtimeDb) => {
            runCredentials('seed', sourceDb, runtimeDb);
            runSql(runtimeDb, `UPDATE credential SET value='${oauthValue('token-2')}', time_updated=2 WHERE id='cred-openai'`);
            runSql(sourceDb, `UPDATE credential SET value='${oauthValue('host-login')}', time_updated=5 WHERE id='cred-openai'`);
            runCredentials('sync', sourceDb, runtimeDb);

            assert.deepStrictEqual(
                querySql(sourceDb, 'SELECT id, value FROM credential ORDER BY id'),
                [['cred-openai', oauthValue('host-login')], ['cred-router', ROUTER_KEY]]
            );
        });
    });

    test('a task cannot forge the baseline: it lives with the entrypoint, not in the runtime database', () => {
        withDatabaseHost((sourceDb, runtimeDb) => {
            runCredentials('seed', sourceDb, runtimeDb);
            // The host logs in again; the task "refreshes" and rewrites any baseline it could reach.
            runSql(sourceDb, `UPDATE credential SET value='${oauthValue('host-login')}' WHERE id='cred-openai'`);
            runSql(runtimeDb, `UPDATE credential SET value='${oauthValue('task-token')}' WHERE id='cred-openai';
                CREATE TABLE propr_original_credential AS SELECT id, '${oauthValue('host-login')}' AS value FROM credential`);
            runCredentials('sync', sourceDb, runtimeDb);
            assert.deepStrictEqual(querySql(sourceDb, "SELECT value FROM credential WHERE id='cred-openai'"), [[oauthValue('host-login')]]);
        });
    });

    test('does not restore a host credential deleted during the run', () => {
        withDatabaseHost((sourceDb, runtimeDb) => {
            runCredentials('seed', sourceDb, runtimeDb);
            runSql(runtimeDb, `UPDATE credential SET value='${oauthValue('token-2')}', time_updated=2 WHERE id='cred-openai'`);
            runSql(sourceDb, `DELETE FROM credential WHERE id='cred-openai'`);
            runCredentials('sync', sourceDb, runtimeDb);

            assert.deepStrictEqual(querySql(sourceDb, 'SELECT id, value FROM credential ORDER BY id'), [['cred-router', ROUTER_KEY]]);
        });
    });

    test('refuses a host opencode.db that is a symlink instead of following it', () => {
        withDatabaseHost((sourceDb) => {
            const real = path.join(path.dirname(sourceDb), 'elsewhere.db');
            fs.renameSync(sourceDb, real);
            fs.symlinkSync(real, sourceDb);
            const result = spawnPinned(sourceDb, credentialsScript, ['baseline']);
            assert.strictEqual(result.status, 3, result.stderr);
            assert.match(result.stderr, /not a regular file \(or is a symlink\)/);
            assert.strictEqual(result.stdout, '');
        });
    });

    test('drops credentials imported from a stale auth.json when the OpenCode 2 host logged out its last credential', () => {
        withDatabaseHost((sourceDb, runtimeDb, authJson) => {
            // `opencode auth logout` (2.4.2) empties the table but leaves auth.json.
            runSql(sourceDb, 'DELETE FROM credential');
            fs.writeFileSync(authJson, JSON.stringify({
                openai: { type: 'oauth', refresh: 'removed', access: 'removed', expires: expiresAt(1) },
                openrouter: { type: 'api', key: 'removed-key' }
            }), { mode: 0o600 });
            const authBefore = fs.readFileSync(authJson, 'utf8');

            assert.strictEqual(JSON.parse(runCredentialsSeed(sourceDb, runtimeDb)).store, 'database');
            assert.deepStrictEqual(querySql(runtimeDb, 'SELECT * FROM credential'), []);

            // A login the task makes in the disposable store must not reach auth.json either.
            runSql(runtimeDb, `INSERT INTO credential VALUES ('task', 'openai', 'Task', 'task-token', NULL, 'oauth', 1, 2, 2)`);
            runCredentials('sync', sourceDb, runtimeDb);
            assert.strictEqual(fs.readFileSync(authJson, 'utf8'), authBefore);
            assert.deepStrictEqual(querySql(sourceDb, 'SELECT * FROM credential'), []);
        });
    });

    test('discard drops every disposable credential and the auth.json copy, and tolerates nothing to drop', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-opencode-discard-'));
        try {
            const runtimeDb = path.join(dir, 'opencode.db');
            const runtimeAuth = path.join(dir, 'auth.json');
            const discard = () => runPython([credentialsScript, 'discard', runtimeDb]);
            // Nothing imported yet: no database, no copy.
            discard();
            assert.strictEqual(fs.existsSync(runtimeDb), false, 'discard creates no database');
            // A database OpenCode has not given a credential table yet.
            runSql(runtimeDb, 'CREATE TABLE session (id TEXT PRIMARY KEY)');
            fs.writeFileSync(runtimeAuth, JSON.stringify({ openai: { type: 'oauth', refresh: 'stale', access: 'stale', expires: expiresAt(1) } }));
            discard();
            assert.strictEqual(fs.existsSync(runtimeAuth), false);
            // Rows OpenCode imported from the copy.
            runSql(runtimeDb, `${createCredentialTable};
                INSERT INTO credential VALUES ('stale', 'openai', 'Stale', 'stale-token', NULL, 'oauth', 1, 1, 1);`);
            fs.writeFileSync(runtimeAuth, '{}');
            discard();
            assert.deepStrictEqual(querySql(runtimeDb, 'SELECT * FROM credential'), []);
            assert.strictEqual(fs.existsSync(runtimeAuth), false);
            // A database it cannot open is an error, so the entrypoint stops.
            fs.writeFileSync(runtimeDb, 'not a database, but long enough to be read as a header..........');
            const result = spawnSync('python3', ['-I', '-B', credentialsScript, 'discard', runtimeDb], { encoding: 'utf8' });
            assert.strictEqual(result.status, 2, result.stderr);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('keeps the auth.json path for a 1.x-schema database with an empty credential table', () => {
        withAuthJsonHost('empty credential table', (dirs) => {
            const runtimeDb = containerRun(dirs, 1, (db) => {
                // The credentials imported from auth.json survive seed.
                assert.deepStrictEqual(querySql(db, 'SELECT integration_id FROM credential ORDER BY integration_id'), [['openai'], ['openrouter']]);
                refreshOpenAi(db, 'refresh-2');
            });
            assert.strictEqual(JSON.parse(baselines.get(runtimeDb)!).store, 'auth.json');
            assert.strictEqual(JSON.parse(fs.readFileSync(dirs.authJson, 'utf8')).openai.refresh, 'refresh-2');
            assert.deepStrictEqual(hostCredentialRows(dirs.sourceDb), []);
        });
    });

    test('baseline IMPORTED_DIR takes a 1.x host\'s entries from the imported copy, not a newer host auth.json', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-opencode-imported-'));
        try {
            const host = path.join(dir, 'host');
            const imported = path.join(dir, 'imported');
            fs.mkdirSync(host);
            fs.mkdirSync(imported);
            const importedAuth = { openai: { type: 'oauth', refresh: 'refresh-1', access: 'access-1', expires: expiresAt(1) } };
            fs.writeFileSync(path.join(imported, 'auth.json'), JSON.stringify(importedAuth));
            // A host login replaced auth.json after the run's copy was taken.
            fs.writeFileSync(path.join(host, 'auth.json'), JSON.stringify({ openai: { type: 'oauth', refresh: 'host-login', access: 'a', expires: expiresAt(2) } }));
            const sourceDb = path.join(host, 'opencode.db');
            assert.deepStrictEqual(JSON.parse(withPinnedSource(sourceDb, ['baseline', imported])), { store: 'auth.json', auth: importedAuth });
            // No imported copy: no entries to write back.
            fs.rmSync(path.join(imported, 'auth.json'));
            assert.deepStrictEqual(JSON.parse(withPinnedSource(sourceDb, ['baseline', imported])), { store: 'auth.json', auth: null });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
