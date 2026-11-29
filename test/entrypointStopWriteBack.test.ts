import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Realistic OAuth expiries: n hours after a point just ahead of now, so a
// larger n is a later expiry and every one is in the future.
const EXPIRY_BASE = Date.now() + 60_000;
const expiresAt = (n: number): number => EXPIRY_BASE + n * 3_600_000;


// ProPR stops task containers (cancel, cost cap, watchdog, deadline) with
// `docker stop`, and docker --init signals only the entrypoint shell. The
// OpenCode and Antigravity entrypoints must forward that signal to the agent,
// wait for it, and still write a refreshed OAuth token back to the host store
// exactly once. These tests run the real scripts as root would (id/su-exec/
// chown stubbed) against a sandbox standing in for the container filesystem.

const credentialsScript = path.join(process.cwd(), 'scripts/opencode-credentials.py');
const POST_TASK_HELPER = path.join(process.cwd(), 'scripts/privileged-post-task.sh');

// Names of commands the post-task steps used to run, or might be tempted to,
// by bare name. The task runs plant.sh, which puts a program for each in a
// directory that leads PATH and that the task owns (in the image:
// /home/node/bin); each records that it ran. None may run after the task.
const PLANTED = ['cp', 'mv', 'rm', 'mkdir', 'chmod', 'chown', 'find', 'dirname', 'timeout', 'su-exec', 'python3', 'env', 'cat', 'id', 'sh'];
function writePlanter(sandbox: Sandbox): { planter: string; plantedLog: string } {
    const planter = path.join(sandbox.dir, 'plant.sh');
    const plantedLog = path.join(sandbox.dir, 'planted.log');
    fs.writeFileSync(planter, [
        '#!/bin/bash',
        `for name in ${PLANTED.join(' ')}; do`,
        `    printf '#!/bin/bash\necho %s >> %q\nexit 99\n' "$name" ${JSON.stringify(plantedLog)} > ${JSON.stringify(sandbox.bin)}/"$name"`,
        `    /bin/chmod 755 ${JSON.stringify(sandbox.bin)}/"$name"`,
        'done',
    ].join('\n'), { mode: 0o755 });
    return { planter, plantedLog };
}
const plantedRuns = (plantedLog: string) => (fs.existsSync(plantedLog) ? fs.readFileSync(plantedLog, 'utf8').trim().split('\n').filter(Boolean) : []);

type Sandbox = { dir: string; bin: string; home: string; stub(name: string, body: string): void; reset(): void };

function makeSandbox(prefix: string): Sandbox {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const bin = path.join(dir, 'bin');
    const home = path.join(dir, 'container', 'home', 'node');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
    const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    // Removes what a previous task planted and restores the root-faking stubs.
    const reset = () => {
        for (const name of PLANTED) fs.rmSync(path.join(bin, name), { force: true });
        stub('id', 'if [ "$1" = "-u" ]; then echo 0; else exec /usr/bin/id "$@"; fi');
        stub('su-exec', 'shift; exec "$@"');
        stub('chown', 'exit 0');
    };
    reset();
    return { dir, bin, home, stub, reset };
}

function installEntrypoint(sandbox: Sandbox, name: string, replacements: Array<[string, string]>, postTaskHelper = POST_TASK_HELPER): string {
    let script = fs.readFileSync(path.join(process.cwd(), 'scripts', name), 'utf8');
    for (const [from, to] of replacements) script = script.replaceAll(from, to);
    // Last, so the checkout path survives the /home/node replacement.
    script = script.replaceAll('/opt/propr/privileged-post-task.sh', postTaskHelper);
    const entrypoint = path.join(sandbox.dir, name);
    fs.writeFileSync(entrypoint, script, { mode: 0o755 });
    return entrypoint;
}

// A host store owned by another UID than node's: 1001, or 1002 when the runner
// itself is 1001 (as on GitHub Actions).
const FOREIGN_ID = process.getuid?.() === 1001 || process.getgid?.() === 1001 ? 1002 : 1001;
const ownerLog = (sandbox: Sandbox) => path.join(sandbox.dir, 'owner.log');
const ownerCalls = (sandbox: Sandbox): unknown[][] => (fs.existsSync(ownerLog(sandbox))
    ? fs.readFileSync(ownerLog(sandbox), 'utf8').trim().split('\n').map(line => JSON.parse(line) as unknown[])
    : []);
const foreignOwnerInstall = (foreign: number, hostDir: string, log: string) => [
    `import sys; sys.dont_write_bytecode = True; sys.path.insert(0, ${JSON.stringify(path.join(process.cwd(), 'test', 'fixtures'))})`,
    `import foreign_owner; foreign_owner.install(${foreign}, ${JSON.stringify(hostDir)}, ${JSON.stringify(log)})`,
].join('; ');

/**
 * The shared post-task helper with a task-file-transfer.py whose root writer
 * sees the host store as owned by `foreign` (see test/fixtures/foreign_owner.py).
 * The values are baked in: post-task steps run with an emptied environment.
 */
function installForeignOwnerPostTask(sandbox: Sandbox, foreign: number, hostDir: string): string {
    const lib = path.join(sandbox.dir, 'post-task-lib');
    fs.mkdirSync(lib);
    fs.copyFileSync(POST_TASK_HELPER, path.join(lib, 'privileged-post-task.sh'));
    const transfer = path.join(process.cwd(), 'scripts', 'task-file-transfer.py');
    fs.writeFileSync(path.join(lib, 'task-file-transfer.py'), [
        'import runpy, sys',
        `if sys.argv[1] == "write": ${foreignOwnerInstall(foreign, hostDir, ownerLog(sandbox))}`,
        `sys.argv[0] = ${JSON.stringify(transfer)}`,
        `runpy.run_path(${JSON.stringify(transfer)}, run_name="__main__")`,
    ].join('\n'));
    return path.join(lib, 'privileged-post-task.sh');
}

/**
 * The shared post-task helper with a task-file-transfer.py that simulates a
 * host login while the container starts: `login` is written to `hostFile`
 * just before or just after the startup step that imports `relpath` (the one
 * that takes its write-back baseline) runs.
 */
function installHostLoginPostTask(sandbox: Sandbox, relpath: string, hostFile: string, login: string, when: 'before' | 'after'): string {
    const lib = path.join(sandbox.dir, 'login-post-task-lib');
    fs.mkdirSync(lib);
    fs.copyFileSync(POST_TASK_HELPER, path.join(lib, 'privileged-post-task.sh'));
    const transfer = path.join(process.cwd(), 'scripts', 'task-file-transfer.py');
    fs.writeFileSync(path.join(lib, 'task-file-transfer.py'), [
        'import runpy, sys',
        // The startup steps; the post-task ones are read and write.
        `startup = sys.argv[1] in ("snapshot", "digest") and sys.argv[3] == ${JSON.stringify(relpath)}`,
        `def login(): open(${JSON.stringify(hostFile)}, "w").write(${JSON.stringify(login)})`,
        `if startup and ${JSON.stringify(when)} == "before": login()`,
        `sys.argv[0] = ${JSON.stringify(transfer)}`,
        'try:',
        `    runpy.run_path(${JSON.stringify(transfer)}, run_name="__main__")`,
        'finally:',
        `    if startup and ${JSON.stringify(when)} == "after": login()`,
    ].join('\n'));
    return path.join(lib, 'privileged-post-task.sh');
}

type RunResult ={ code: number | null; stderr: string; stopSeconds?: number; taskPid?: number };

/** Runs the entrypoint; with `signal`, sends it once the task reports it has refreshed and is still working. */
async function runEntrypoint(entrypoint: string, args: string[], env: NodeJS.ProcessEnv, ready: string, signal?: NodeJS.Signals): Promise<RunResult> {
    const child = spawn('/bin/bash', [entrypoint, ...args], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    child.stdin.end('prompt');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const exited = new Promise<number | null>(resolve => { child.on('exit', code => resolve(code)); });
    if (!signal) return { code: await exited, stderr };
    const deadline = Date.now() + 20_000;
    while (!(fs.existsSync(ready) && fs.readFileSync(ready, 'utf8').trim())) {
        assert.ok(Date.now() < deadline, `task never started: ${stderr}`);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    const taskPid = Number(fs.readFileSync(ready, 'utf8').trim());
    const stoppedAt = Date.now();
    child.kill(signal);
    const code = await Promise.race([exited, new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 20_000))]);
    if (code === 'timeout') {
        child.kill('SIGKILL');
        assert.fail(`entrypoint did not exit after ${signal}: ${stderr}`);
    }
    return { code, stderr, stopSeconds: (Date.now() - stoppedAt) / 1000, taskPid };
}

// The OpenCode helper calls of one run. The root steps (baseline, write-back)
// hold the pinned host store; node's steps (seed, export) never do. export and
// sync-from-stdin run as one pipeline, so their order is free.
const helperCalls = (log: string) => fs.readFileSync(log, 'utf8').trim().split('\n');
function assertOneWriteBack(log: string, beforeWriteBack: string[] = ['baseline pinned', 'seed']): void {
    const calls = helperCalls(log);
    assert.deepEqual(calls.slice(0, beforeWriteBack.length), beforeWriteBack);
    assert.deepEqual(calls.slice(beforeWriteBack.length).sort(), ['export', 'sync-from-stdin pinned']);
}

function assertStopped(result: RunResult, signal: NodeJS.Signals): void {
    assert.equal(result.code, signal === 'SIGTERM' ? 143 : 130, result.stderr);
    assert.ok(result.stopSeconds! < 5, `stopped in ${result.stopSeconds}s, not within a few seconds`);
    assert.throws(() => process.kill(result.taskPid!, 0), `the task was stopped, not orphaned: ${result.stderr}`);
}

describe('opencode-entrypoint.sh stop handling', () => {
    const opencode2Tables = 'CREATE TABLE migration (id TEXT PRIMARY KEY); CREATE TABLE session_v2 (id TEXT PRIMARY KEY); CREATE TABLE machine (id TEXT PRIMARY KEY)';
    // One line: it is embedded in a stub script as a double-quoted argument.
    const credentialTable = 'CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, '
        + 'connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)';
    // A later refresh (higher number) expires later, as a real one does.
    const oauth = (refresh: string) => JSON.stringify({ type: 'oauth', methodID: 'oauth', refresh, access: `access-${refresh}`, expires: expiresAt(Number(refresh.replace(/\D/g, '')) || 1) });
    const sql = (db: string, script: string) => execFileSync('python3', ['-I', '-B', '-c', 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.executescript(sys.argv[2])', db, script]);
    const hostValue = (db: string) => execFileSync('python3', ['-I', '-B', '-c', 'import sqlite3, sys\nprint(sqlite3.connect(sys.argv[1]).execute("SELECT value FROM credential WHERE id=\'cred-openai\'").fetchone()[0])', db], { encoding: 'utf8' }).trim();

    type OpenCodeContext = { entrypoint: string; env: NodeJS.ProcessEnv; hostDb: string; ready: string; helperLog: string; plantedLog: string; runtimeData: string; source: string; sandbox: Sandbox };
    type PostTaskFactory = (sandbox: Sandbox, source: string) => string;
    async function withOpenCode(body: (ctx: OpenCodeContext) => Promise<void>, options: { foreignOwner?: number; postTask?: PostTaskFactory } = {}): Promise<void> {
        const sandbox = makeSandbox('propr-opencode-stop-');
        const { planter, plantedLog } = writePlanter(sandbox);
        try {
            const source = path.join(sandbox.dir, 'host', 'opencode');
            fs.mkdirSync(source, { recursive: true });
            const hostDb = path.join(source, 'opencode.db');
            sql(hostDb, `${opencode2Tables}; ${credentialTable};
                INSERT INTO credential VALUES ('cred-openai', 'openai', 'ChatGPT', '${oauth('refresh-1')}', NULL, 'oauth', 1, 1, 1);`);
            const helperLog = path.join(sandbox.dir, 'helper.log');
            const helper = path.join(sandbox.dir, 'opencode-credentials.py');
            fs.writeFileSync(helper, [
                'import os, runpy, sys',
                // The action, and whether it holds the pinned host store (fd 9):
                // only the root steps may, never the node steps.
                `with open(${JSON.stringify(helperLog)}, "a") as log: log.write(sys.argv[1] + (" pinned" if os.path.isdir("/proc/self/fd/9") else "") + "\\n")`,
                // The root writer, facing a store owned by another UID.
                ...(options.foreignOwner ? [
                    `if sys.argv[1] == "sync-from-stdin": ${foreignOwnerInstall(options.foreignOwner, source, ownerLog(sandbox))}`,
                    // node's own steps cannot even look into the private store.
                    `if sys.argv[1] in ("seed", "export"): sys.dont_write_bytecode = True; sys.path.insert(0, ${JSON.stringify(path.join(process.cwd(), 'test', 'fixtures'))}); import foreign_owner; foreign_owner.deny_access(${JSON.stringify(source)})`,
                ] : []),
                `sys.argv[0] = ${JSON.stringify(credentialsScript)}`,
                `runpy.run_path(${JSON.stringify(credentialsScript)}, run_name="__main__")`,
            ].join('\n'));
            // OpenCode 2.x: --version, and `auth list --standalone` creates the
            // disposable schema (PROPR_TEST_INIT_EXTRA runs while it initializes).
            sandbox.stub('opencode', [
                'if [ "$1" = "--version" ]; then echo "opencode v2.4.2"; exit 0; fi',
                `python3 -I -B -c 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.executescript(sys.argv[2])' "$XDG_DATA_HOME/opencode/opencode.db" ${JSON.stringify(credentialTable)}`,
                'if [ "$1" = "auth" ] && [ -n "${PROPR_TEST_INIT_EXTRA:-}" ]; then eval "$PROPR_TEST_INIT_EXTRA"; fi',
            ].join('\n'));
            const ready = path.join(sandbox.dir, 'task.pid');
            // The agent refreshes the ChatGPT token in the disposable DB, plants
            // programs named like the post-task commands, then keeps working.
            sandbox.stub('fake-agent', [
                'cat >/dev/null',
                `python3 -I -B -c 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.execute("UPDATE credential SET value=?, time_updated=2 WHERE id=?", (sys.argv[2], "cred-openai"))' "$XDG_DATA_HOME/opencode/opencode.db" ${JSON.stringify(oauth('refresh-2'))}`,
                'if [ -n "${PROPR_TEST_TASK_EXTRA:-}" ]; then eval "$PROPR_TEST_TASK_EXTRA"; fi',
                `/bin/bash ${JSON.stringify(planter)}`,
                'if [ -n "${PROPR_TEST_HANG:-}" ]; then echo $$ > "$PROPR_TEST_HANG"; exec sleep 60; fi',
                'exit "${PROPR_TEST_EXIT:-0}"',
            ].join('\n'));
            if (options.foreignOwner) {
                // A private store: 0700 directory, 0600 files.
                fs.chmodSync(hostDb, 0o600);
                fs.chmodSync(source, 0o700);
            }
            const postTask = options.postTask ? options.postTask(sandbox, source)
                : options.foreignOwner ? installForeignOwnerPostTask(sandbox, options.foreignOwner, source) : POST_TASK_HELPER;
            const entrypoint = installEntrypoint(sandbox, 'opencode-entrypoint.sh', [['/home/node', sandbox.home]], postTask);
            const env: NodeJS.ProcessEnv = {
                PATH: `${sandbox.bin}:${process.env.PATH}`,
                HOME: sandbox.home,
                OPENCODE_CONFIG_DIR: path.join(sandbox.home, '.config', 'opencode'),
                XDG_DATA_HOME: path.join(sandbox.dir, 'container', 'tmp', 'propr-opencode-data'),
                XDG_STATE_HOME: path.join(sandbox.dir, 'container', 'tmp', 'propr-opencode-state'),
                PROPR_EPHEMERAL_STATE: '1',
                PROPR_OPENCODE_SOURCE_DATA: source,
                PROPR_OPENCODE_CREDENTIALS_HELPER: helper,
                PYTHONDONTWRITEBYTECODE: '1',
            };
            await body({ entrypoint, env, hostDb, ready, helperLog, plantedLog, runtimeData: path.join(env.XDG_DATA_HOME!, 'opencode'), source, sandbox });
        } finally {
            fs.rmSync(sandbox.dir, { recursive: true, force: true });
        }
    }

    test('a normal exit writes the refreshed token back once and keeps the task status', async () => {
        await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog, plantedLog }) => {
            const result = await runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_EXIT: '7' }, ready);
            assert.equal(result.code, 7, result.stderr);
            assert.equal(hostValue(hostDb), oauth('refresh-2'));
            assertOneWriteBack(helperLog);
            assert.doesNotMatch(result.stderr, /Warning: could not/);
            assert.deepEqual(plantedRuns(plantedLog), [], 'post-task steps ran programs the task planted on PATH');
        });
    });

    test('copies account.json back as data and refuses one the task replaced with a symlink or hard link', async () => {
        await withOpenCode(async ({ entrypoint, env, ready, plantedLog, runtimeData, source, sandbox }) => {
            const secret = path.join(path.dirname(source), 'not-for-the-host');
            fs.writeFileSync(secret, 'secret');
            fs.writeFileSync(path.join(source, 'account.json'), '{"seeded":true}', { mode: 0o600 });
            // Each run starts from a fresh container: disposable state and PATH as built.
            const run = (extra: string) => {
                sandbox.reset();
                fs.rmSync(runtimeData, { recursive: true, force: true });
                return runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_TASK_EXTRA: extra }, ready);
            };
            const refreshed = await run(`printf '{"refreshed":true}' > ${JSON.stringify(path.join(runtimeData, 'account.json'))}`);
            assert.equal(refreshed.code, 0, refreshed.stderr);
            assert.equal(fs.readFileSync(path.join(source, 'account.json'), 'utf8'), '{"refreshed":true}');
            assert.equal(fs.statSync(path.join(source, 'account.json')).mode & 0o777, 0o600);
            for (const link of [`ln -sf ${JSON.stringify(secret)}`, `ln -f ${JSON.stringify(secret)}`]) {
                const result = await run(`rm -f ${JSON.stringify(path.join(runtimeData, 'account.json'))}; ${link} ${JSON.stringify(path.join(runtimeData, 'account.json'))}`);
                assert.equal(result.code, 0, result.stderr);
                assert.equal(fs.readFileSync(path.join(source, 'account.json'), 'utf8'), '{"refreshed":true}', `${link}: the host keeps its file`);
                assert.match(result.stderr, /Warning: could not sync refreshed OpenCode credential file account\.json/);
            }
            assert.deepEqual(plantedRuns(plantedLog), []);
        });
    });

    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        test(`forwards ${signal} to the agent and still writes the refreshed token back once`, async () => {
            await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog }) => {
                const result = await runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_HANG: ready }, ready, signal);
                assertStopped(result, signal);
                assert.equal(hostValue(hostDb), oauth('refresh-2'));
                assertOneWriteBack(helperLog);
            });
        });
    }

    // Production topology: the entrypoint runs the opencode-run wrapper, which
    // reads the prompt from stdin and runs `opencode run` as its own child. The
    // signal must reach that child, and the write-back must wait for it to exit.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        test(`forwards ${signal} through opencode-run to OpenCode before writing back`, async () => {
            await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog }) => {
                const bin = env.PATH!.split(':')[0];
                fs.copyFileSync(path.join(process.cwd(), 'scripts/opencode-run.sh'), path.join(bin, 'opencode-run'));
                fs.chmodSync(path.join(bin, 'opencode-run'), 0o755);
                const stub = path.join(bin, 'opencode');
                const realStub = fs.readFileSync(stub, 'utf8').replace('#!/bin/bash\n', '');
                // `opencode run`: check the attached prompt, refresh the token, then work
                // until stopped; logging its exit (after a delay) orders it against sync.
                fs.writeFileSync(stub, [
                    '#!/bin/bash',
                    'if [ "$1" = "run" ]; then',
                    '    prompt=""; while [ $# -gt 0 ]; do if [ "$1" = "--file" ]; then prompt="$2"; fi; shift; done',
                    '    [ "$(cat "$prompt")" = "prompt" ] || exit 9',
                    `    python3 -I -B -c 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.execute("UPDATE credential SET value=?, time_updated=2 WHERE id=?", (sys.argv[2], "cred-openai"))' "$XDG_DATA_HOME/opencode/opencode.db" ${JSON.stringify(oauth('refresh-2'))}`,
                    `    stop() { kill "$worker" 2>/dev/null; sleep 0.3; echo agent-stopped >> ${JSON.stringify(helperLog)}; exit "$1"; }`,
                    "    trap 'stop 143' TERM; trap 'stop 130' INT",
                    '    sleep 60 & worker=$!',
                    '    echo $$ > "$PROPR_TEST_HANG"',
                    '    wait "$worker"; exit 0',
                    'fi',
                    realStub,
                ].join('\n'), { mode: 0o755 });
                const tmp = path.join(path.dirname(ready), 'tmp');
                fs.mkdirSync(tmp);
                const result = await runEntrypoint(entrypoint, ['opencode-run', '--format', 'json'], { ...env, PROPR_TEST_HANG: ready, TMPDIR: tmp }, ready, signal);
                assertStopped(result, signal);
                assert.equal(hostValue(hostDb), oauth('refresh-2'));
                assertOneWriteBack(helperLog, ['baseline pinned', 'seed', 'agent-stopped']);
                assert.deepEqual(fs.readdirSync(tmp), [], 'opencode-run still removes the prompt file');
            });
        });
    }

    test('a stalled write-back is bounded and reported instead of outliving the stop timeout', async () => {
        await withOpenCode(async ({ entrypoint, env, ready }) => {
            const stalled = path.join(path.dirname(ready), 'stalled-helper.py');
            fs.writeFileSync(stalled, [
                'import runpy, sys, time',
                'if sys.argv[1] == "sync-from-stdin": time.sleep(30)',
                `sys.argv[0] = ${JSON.stringify(credentialsScript)}`,
                `runpy.run_path(${JSON.stringify(credentialsScript)}, run_name="__main__")`,
            ].join('\n'));
            const result = await runEntrypoint(entrypoint, ['fake-agent'], {
                ...env, PROPR_TEST_HANG: ready, PROPR_OPENCODE_CREDENTIALS_HELPER: stalled, PROPR_CREDENTIAL_WRITE_BACK_TIMEOUT: '1',
            }, ready, 'SIGTERM');
            assertStopped(result, 'SIGTERM');
            assert.match(result.stderr, /Warning: could not write refreshed OpenCode credentials back/);
        });
    });

    // The host store belongs to another UID than node's and is private (0700
    // directory, 0600 files), as for an operator whose server user is not
    // UID 1000. node cannot traverse it, so it never gets the pinned store: the
    // baseline and the final write keep root's rights, everything else is node's.
    for (const signal of [undefined, 'SIGTERM'] as const) {
        test(`${signal ? `after ${signal}, ` : ''}writes the refresh into a private OpenCode 2 database owned by another UID in place, keeping its owner and mode`, async () => {
            await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog, source, sandbox }) => {
                const before = fs.statSync(hostDb);
                const result = await runEntrypoint(entrypoint, ['fake-agent'], signal ? { ...env, PROPR_TEST_HANG: ready } : env, ready, signal);
                if (signal) assertStopped(result, signal); else assert.equal(result.code, 0, result.stderr);
                assert.deepEqual(JSON.parse(hostValue(hostDb)), JSON.parse(oauth('refresh-2')));
                assertOneWriteBack(helperLog);
                // One SQLite transaction in place: same file, no ownership change.
                assert.equal(fs.statSync(hostDb).ino, before.ino);
                assert.deepEqual(ownerCalls(sandbox).filter(call => call[0] !== 'replace'), []);
                assert.equal(fs.statSync(hostDb).mode & 0o7777, 0o600);
                assert.equal(fs.statSync(source).mode & 0o7777, 0o700, 'the store directory mode is untouched');
                assert.deepEqual(fs.readdirSync(source), ['opencode.db'], 'no journal or temporary file is left behind');
                assert.doesNotMatch(result.stderr, /Warning: could not/);
            }, { foreignOwner: FOREIGN_ID });
        });
    }

    // A 1.x host store: only auth.json. `opencode auth list` (2.4.2) imports
    // its disposable copy into the disposable database as row `cred-run`.
    const legacyHostAuth = {
        openai: { type: 'oauth', refresh: 'refresh-1', access: 'access-refresh-1', expires: expiresAt(1), accountId: 'acct' },
        openrouter: { type: 'api', key: 'router-key' },
    };
    const writeRuntimeRow = (runtimeDb: string, statement: string, id: string, value: string) =>
        `python3 -I -B -c 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.execute(sys.argv[2], (sys.argv[3], sys.argv[4]))' ${JSON.stringify(runtimeDb)} ${JSON.stringify(statement)} ${JSON.stringify(id)} ${JSON.stringify(value)}`;
    function legacyHost(hostDb: string, source: string, runtimeData: string) {
        fs.rmSync(hostDb);
        const authJson = path.join(source, 'auth.json');
        fs.writeFileSync(authJson, JSON.stringify(legacyHostAuth), { mode: 0o600 });
        const runtimeDb = path.join(runtimeData, 'opencode.db');
        const { accountId: _accountId, ...imported } = legacyHostAuth.openai;
        return {
            authJson,
            runtimeDb,
            importAtInit: writeRuntimeRow(runtimeDb, 'INSERT INTO credential VALUES (?, \'openai\', \'imported\', ?, NULL, NULL, NULL, 1, 1)', 'cred-run', JSON.stringify({ ...imported, methodID: 'oauth' })),
        };
    }

    test('writes the refresh to a 1.x host\'s private auth.json owned by another UID, keeping its owner, group and mode', async () => {
        await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog, runtimeData, source, sandbox }) => {
            const { authJson, runtimeDb, importAtInit } = legacyHost(hostDb, source, runtimeData);
            const hostAuth = legacyHostAuth;
            // The task refreshes the imported row.
            const refresh = writeRuntimeRow(runtimeDb, 'UPDATE credential SET value=?2, time_updated=2 WHERE id=?1', 'cred-run', oauth('refresh-2'));
            const result = await runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_INIT_EXTRA: importAtInit, PROPR_TEST_TASK_EXTRA: refresh }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(fs.readFileSync(authJson, 'utf8')), {
                ...hostAuth, openai: { ...hostAuth.openai, refresh: 'refresh-2', access: 'access-refresh-2', expires: expiresAt(2) },
            });
            assertOneWriteBack(helperLog);
            const calls = ownerCalls(sandbox);
            assert.deepEqual(calls.filter(call => call[0] !== 'replace').map(call => [call[0], call.slice(2)]), [['fchown', [FOREIGN_ID, FOREIGN_ID]]],
                `ownership set once, on the temporary file's descriptor: ${JSON.stringify(calls)}`);
            assert.match(String(calls[0][1]), /^auth\.json\.propr-tmp-/);
            assert.deepEqual(calls.at(-1), ['replace', 'auth.json', true, 0o600], 'replaced from the same directory with the original mode');
            assert.equal(fs.statSync(authJson).mode & 0o7777, 0o600);
            assert.equal(fs.statSync(source).mode & 0o7777, 0o700);
            assert.deepEqual(fs.readdirSync(source), ['auth.json'], 'no database is created, no temporary file is left behind');
        }, { foreignOwner: FOREIGN_ID });
    });

    test('a login the task adds for a 1.x host\'s imported integration does not replace the host login', async () => {
        await withOpenCode(async ({ entrypoint, env, hostDb, ready, runtimeData, source }) => {
            const { authJson, runtimeDb, importAtInit } = legacyHost(hostDb, source, runtimeData);
            const before = fs.readFileSync(authJson, 'utf8');
            // The imported row is unchanged; the task signs in to another account
            // of the same provider, which creates a new row.
            const otherLogin = writeRuntimeRow(runtimeDb, 'INSERT INTO credential VALUES (?, \'openai\', \'Other account\', ?, NULL, NULL, NULL, 2, 2)', 'cred-task',
                JSON.stringify({ type: 'oauth', methodID: 'oauth', refresh: 'other-refresh', access: 'other-access', expires: expiresAt(7), accountId: 'other' }));
            const result = await runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_INIT_EXTRA: importAtInit, PROPR_TEST_TASK_EXTRA: otherLogin }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(fs.readFileSync(authJson, 'utf8'), before, 'the host login is kept byte for byte');
            assert.doesNotMatch(result.stderr, /Wrote refreshed OpenCode OAuth credentials back/);
            assert.doesNotMatch(result.stderr, /Warning: could not/);
        }, { foreignOwner: FOREIGN_ID });
    });

    test('copies a refreshed account.json back to a private store owned by another UID, keeping its owner, group and mode', async () => {
        await withOpenCode(async ({ entrypoint, env, ready, runtimeData, source, sandbox }) => {
            const account = path.join(source, 'account.json');
            fs.writeFileSync(account, '{"seeded":true}', { mode: 0o600 });
            const result = await runEntrypoint(entrypoint, ['fake-agent'], {
                ...env, PROPR_TEST_TASK_EXTRA: `printf '{"refreshed":true}' > ${JSON.stringify(path.join(runtimeData, 'account.json'))}`,
            }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(fs.readFileSync(account, 'utf8'), '{"refreshed":true}');
            const calls = ownerCalls(sandbox).filter(call => String(call[1]).startsWith('account.json'));
            assert.deepEqual(calls.filter(call => call[0] !== 'replace').map(call => [call[0], call.slice(2)]), [['fchown', [FOREIGN_ID, FOREIGN_ID]]]);
            assert.deepEqual(calls.at(-1), ['replace', 'account.json', true, 0o600]);
            assert.equal(fs.statSync(account).mode & 0o7777, 0o600);
            assert.equal(fs.statSync(source).mode & 0o7777, 0o700);
        }, { foreignOwner: FOREIGN_ID });
    });

    test('a host login to account.json during the run wins over the refreshed copy', async () => {
        await withOpenCode(async ({ entrypoint, env, ready, runtimeData, source }) => {
            const account = path.join(source, 'account.json');
            fs.writeFileSync(account, '{"seeded":true}', { mode: 0o600 });
            const result = await runEntrypoint(entrypoint, ['fake-agent'], {
                ...env,
                PROPR_TEST_TASK_EXTRA: [
                    `printf '{"refreshed":true}' > ${JSON.stringify(path.join(runtimeData, 'account.json'))}`,
                    `printf '{"host-login":true}' > ${JSON.stringify(account)}`,
                ].join('; '),
            }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(fs.readFileSync(account, 'utf8'), '{"host-login":true}');
            assert.match(result.stderr, /OpenCode host account\.json changed during the run/);
        });
    });

    test('a host login during the run wins over the refreshed database row', async () => {
        await withOpenCode(async ({ entrypoint, env, hostDb, ready }) => {
            const login = oauth('host-login');
            const result = await runEntrypoint(entrypoint, ['fake-agent'], {
                ...env,
                PROPR_TEST_TASK_EXTRA: `python3 -I -B -c 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.execute("UPDATE credential SET value=? WHERE id=?", (sys.argv[2], "cred-openai"))' ${JSON.stringify(hostDb)} ${JSON.stringify(login)}`,
            }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(hostValue(hostDb), login);
        });
    });

    // Fail closed: when the baseline or seed fails, an OpenCode 2 host's
    // authoritative credential table has not replaced what `opencode auth
    // list` imported from a leftover legacy auth.json (OpenCode 2 logout
    // leaves it behind), so the task must not start with those credentials.
    const staleAuth = { openai: { type: 'oauth', refresh: 'logged-out', access: 'access-logged-out', expires: expiresAt(1) } };
    function staleLegacyAuth(sandbox: Sandbox, source: string, runtimeData: string) {
        const authJson = path.join(source, 'auth.json');
        fs.writeFileSync(authJson, JSON.stringify(staleAuth), { mode: 0o600 });
        const runtimeDb = path.join(runtimeData, 'opencode.db');
        // What `opencode auth list --standalone` imports from the disposable auth.json copy.
        const init = path.join(sandbox.dir, 'import-auth-json.py');
        fs.writeFileSync(init, [
            'import json, sqlite3, sys',
            'entry = json.load(open(sys.argv[1]))["openai"]',
            'with sqlite3.connect(sys.argv[2]) as db: db.execute("INSERT INTO credential (id, integration_id, label, value) VALUES (?, ?, ?, ?)", ("cred-stale", "openai", "imported", json.dumps(entry)))',
        ].join('\n'));
        const importAtInit = `python3 -I -B ${JSON.stringify(init)} ${JSON.stringify(path.join(runtimeData, 'auth.json'))} ${JSON.stringify(runtimeDb)}`;
        // The task records the credentials it starts with, and whether the copy is still there.
        const seen = path.join(sandbox.dir, 'task-credentials.json');
        const recordAtTask = `python3 -I -B -c 'import json, os, sqlite3, sys\nrows = sqlite3.connect(sys.argv[1]).execute("SELECT id, value FROM credential").fetchall()\njson.dump({"rows": rows, "authJson": os.path.lexists(sys.argv[2])}, open(sys.argv[3], "w"))' ${JSON.stringify(runtimeDb)} ${JSON.stringify(path.join(runtimeData, 'auth.json'))} ${JSON.stringify(seen)}`;
        return { authJson, runtimeDb, importAtInit, recordAtTask, seen };
    }
    /** The host opencode.db becomes a symlink to an OpenCode 2 database whose last credential was logged out. */
    function symlinkLoggedOutDatabase(hostDb: string, sandbox: Sandbox): string {
        const real = path.join(sandbox.dir, 'elsewhere', 'opencode.db');
        fs.mkdirSync(path.dirname(real));
        fs.renameSync(hostDb, real);
        sql(real, 'DELETE FROM credential');
        fs.symlinkSync(real, hostDb);
        return real;
    }
    const credentialCount = (db: string) => Number(execFileSync('python3', ['-I', '-B', '-c', 'import sqlite3, sys\nprint(sqlite3.connect(sys.argv[1]).execute("SELECT count(*) FROM credential").fetchone()[0])', db], { encoding: 'utf8' }).trim());

    test('a symlinked OpenCode 2 database whose credentials were logged out does not let a leftover auth.json authenticate the task', async () => {
        await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog, plantedLog, runtimeData, source, sandbox }) => {
            const real = symlinkLoggedOutDatabase(hostDb, sandbox);
            const { authJson, importAtInit, recordAtTask, seen } = staleLegacyAuth(sandbox, source, runtimeData);
            const authBefore = fs.readFileSync(authJson, 'utf8');
            const result = await runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_INIT_EXTRA: importAtInit, PROPR_TEST_TASK_EXTRA: recordAtTask }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { rows: [], authJson: false },
                'the task starts without the credentials imported from the stale auth.json, nor the copy they came from');
            assert.deepEqual(helperCalls(helperLog), ['baseline pinned', 'discard'], 'no seed, and nothing is written back');
            assert.match(result.stderr, /not a regular file \(or is a symlink\)/);
            assert.match(result.stderr, /could not record the OpenCode host credentials; the run starts without stored OpenCode credentials/);
            assert.equal(fs.readFileSync(authJson, 'utf8'), authBefore, 'the host auth.json is untouched');
            assert.equal(fs.readlinkSync(hostDb), real, 'the host symlink is untouched');
            assert.equal(credentialCount(real), 0, 'the database behind it is untouched');
            assert.deepEqual(plantedRuns(plantedLog), []);
        });
    });

    test('a failed seed does not let a leftover auth.json authenticate the task', async () => {
        await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog, runtimeData, source, sandbox }) => {
            const { importAtInit, recordAtTask, seen } = staleLegacyAuth(sandbox, source, runtimeData);
            // A disposable credential table seed cannot insert the host rows into:
            // its transaction rolls back, keeping the imported rows.
            const narrowTable = `python3 -I -B -c 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.executescript("DROP TABLE credential; CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT)")' ${JSON.stringify(path.join(runtimeData, 'opencode.db'))}`;
            const result = await runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_INIT_EXTRA: `${narrowTable}; ${importAtInit}`, PROPR_TEST_TASK_EXTRA: recordAtTask }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { rows: [], authJson: false });
            assert.deepEqual(helperCalls(helperLog), ['baseline pinned', 'seed', 'discard']);
            assert.match(result.stderr, /could not record the OpenCode host credentials/);
            assert.equal(hostValue(hostDb), oauth('refresh-1'), 'the host row is untouched');
        });
    });

    test('does not start the task when the imported credentials cannot be dropped', async () => {
        await withOpenCode(async ({ entrypoint, env, hostDb, ready, helperLog, runtimeData, source, sandbox }) => {
            symlinkLoggedOutDatabase(hostDb, sandbox);
            const { recordAtTask, seen } = staleLegacyAuth(sandbox, source, runtimeData);
            // A disposable database discard cannot open.
            const corrupt = `printf 'not a database, but long enough to be read as a header..........' > ${JSON.stringify(path.join(runtimeData, 'opencode.db'))}`;
            const result = await runEntrypoint(entrypoint, ['fake-agent'], { ...env, PROPR_TEST_INIT_EXTRA: corrupt, PROPR_TEST_TASK_EXTRA: recordAtTask }, ready);
            assert.equal(result.code, 1, result.stderr);
            assert.match(result.stderr, /could not drop the OpenCode credentials imported for this run .*; not starting the task/);
            assert.equal(fs.existsSync(seen), false, 'the task never ran');
            assert.deepEqual(helperCalls(helperLog), ['baseline pinned', 'discard']);
        });
    });

    // Startup interleavings: a host login lands between the steps that import
    // the credentials and take their write-back baseline. The baseline must be
    // what the run imported, whichever side of the login the import fell on.
    for (const refreshed of [false, true]) {
        test(`a 1.x host login while OpenCode initializes is ${refreshed ? 'kept over a refresh of the imported login' : 'not overwritten by the imported login'}`, async () => {
            await withOpenCode(async ({ entrypoint, env, hostDb, ready, runtimeData, source, sandbox }) => {
                fs.rmSync(hostDb);
                const authJson = path.join(source, 'auth.json');
                const imported = { openai: { type: 'oauth', refresh: 'refresh-1', access: 'access-refresh-1', expires: expiresAt(1) } };
                const hostLogin = JSON.stringify({ openai: { type: 'oauth', refresh: 'host-login', access: 'access-host-login', expires: expiresAt(5) } });
                fs.writeFileSync(authJson, JSON.stringify(imported), { mode: 0o600 });
                const runtimeDb = path.join(runtimeData, 'opencode.db');
                // `opencode auth list` imports the disposable auth.json copy into
                // the disposable database; meanwhile the host signs in again.
                const init = path.join(sandbox.dir, 'init.py');
                fs.writeFileSync(init, [
                    'import json, sqlite3, sys',
                    'runtime_auth, runtime_db, host_auth, login = sys.argv[1:5]',
                    'entry = json.load(open(runtime_auth))["openai"]',
                    'with sqlite3.connect(runtime_db) as db: db.execute("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, NULL, 1, 1)", ("cred-run", "openai", "imported", json.dumps(entry)))',
                    'open(host_auth, "w").write(login)',
                ].join('\n'));
                const refresh = `python3 -I -B -c 'import sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db: db.execute("UPDATE credential SET value=? WHERE id=?", (sys.argv[2], "cred-run"))' ${JSON.stringify(runtimeDb)} ${JSON.stringify(oauth('refresh-2'))}`;
                const result = await runEntrypoint(entrypoint, ['fake-agent'], {
                    ...env,
                    PROPR_TEST_INIT_EXTRA: `python3 -I -B ${JSON.stringify(init)} ${JSON.stringify(path.join(runtimeData, 'auth.json'))} ${JSON.stringify(runtimeDb)} ${JSON.stringify(authJson)} ${JSON.stringify(hostLogin)}`,
                    ...(refreshed ? { PROPR_TEST_TASK_EXTRA: refresh } : {}),
                }, ready);
                assert.equal(result.code, 0, result.stderr);
                assert.equal(fs.readFileSync(authJson, 'utf8'), hostLogin, 'the host login is kept byte for byte');
                assert.doesNotMatch(result.stderr, /Wrote refreshed OpenCode OAuth credentials back/);
            });
        });
    }

    for (const when of ['before', 'after'] as const) {
        test(`a host login to account.json just ${when} the startup import: the baseline is the imported copy`, async () => {
            const imported = path.join(os.tmpdir(), `propr-opencode-imported-${process.pid}-${when}`);
            try {
                await withOpenCode(async ({ entrypoint, env, ready, runtimeData, source }) => {
                    const account = path.join(source, 'account.json');
                    fs.writeFileSync(account, '{"seeded":true}', { mode: 0o600 });
                    const runtimeAccount = JSON.stringify(path.join(runtimeData, 'account.json'));
                    const result = await runEntrypoint(entrypoint, ['fake-agent'], {
                        ...env,
                        PROPR_TEST_TASK_EXTRA: `/bin/cp ${runtimeAccount} ${JSON.stringify(imported)}; printf '{"refreshed":true}' > ${runtimeAccount}`,
                    }, ready);
                    assert.equal(result.code, 0, result.stderr);
                    if (when === 'before') {
                        // The run imported the new login and refreshed it: the refresh is kept.
                        assert.equal(fs.readFileSync(imported, 'utf8'), '{"host-login":true}');
                        assert.equal(fs.readFileSync(account, 'utf8'), '{"refreshed":true}');
                    } else {
                        // The run refreshed the older login: the newer host login wins.
                        assert.equal(fs.readFileSync(imported, 'utf8'), '{"seeded":true}');
                        assert.equal(fs.readFileSync(account, 'utf8'), '{"host-login":true}');
                        assert.match(result.stderr, /OpenCode host account\.json changed during the run/);
                    }
                }, { postTask: (sandbox, source) => installHostLoginPostTask(sandbox, 'account.json', path.join(source, 'account.json'), '{"host-login":true}', when) });
            } finally {
                fs.rmSync(imported, { force: true });
            }
        });
    }
});

describe('antigravity-entrypoint.sh stop handling', () => {
    const tokenPath = path.join('antigravity-cli', 'antigravity-oauth-token');
    // agy's token file: a Go oauth2.Token. A refresh brings a new access token
    // and a later expiry; the host login made during startup expires earlier.
    const agyToken = (access: string, hours: number) => JSON.stringify({
        access_token: `ya29.${access}`, token_type: 'Bearer', refresh_token: '1//refresh-token', expiry: new Date(expiresAt(hours)).toISOString(),
    });
    const AGY_TOKEN_1 = agyToken('access-1', 1);
    const AGY_HOST_LOGIN = agyToken('host-login', 1.5);
    const AGY_TOKEN_2 = agyToken('access-2', 2);

    type AntigravityContext = { entrypoint: string; env: NodeJS.ProcessEnv; hostToken: string; ready: string; plantedLog: string; sandbox: Sandbox };
    async function withAntigravity(body: (ctx: AntigravityContext) => Promise<void>, options: { foreignOwner?: number; postTask?: (sandbox: Sandbox, hostToken: string) => string } = {}): Promise<void> {
        const sandbox = makeSandbox('propr-agy-stop-');
        const { planter, plantedLog } = writePlanter(sandbox);
        try {
            const source = path.join(sandbox.dir, 'host', '.gemini');
            const hostToken = path.join(source, tokenPath);
            fs.mkdirSync(path.dirname(hostToken), { recursive: true });
            fs.writeFileSync(hostToken, AGY_TOKEN_1, { mode: 0o600 });
            const ready = path.join(sandbox.dir, 'task.pid');
            // agy refreshes its Google token in the disposable HOME, plants
            // programs named like the post-task commands, then keeps working.
            sandbox.stub('fake-agy', [
                'cat >/dev/null',
                `if [ -n "\${PROPR_TEST_IMPORTED:-}" ]; then /bin/cp "$HOME/.gemini/${tokenPath}" "$PROPR_TEST_IMPORTED"; fi`,
                `printf '%s' '${AGY_TOKEN_2}' > "$HOME/.gemini/${tokenPath}"`,
                'if [ -n "${PROPR_TEST_TASK_EXTRA:-}" ]; then eval "$PROPR_TEST_TASK_EXTRA"; fi',
                `/bin/bash ${JSON.stringify(planter)}`,
                'if [ -n "${PROPR_TEST_HANG:-}" ]; then echo $$ > "$PROPR_TEST_HANG"; exec /bin/sleep 60; fi',
                'exit "${PROPR_TEST_EXIT:-0}"',
            ].join('\n'));
            if (options.foreignOwner) {
                // A private store: 0700 directories, 0600 token.
                fs.chmodSync(path.dirname(hostToken), 0o700);
                fs.chmodSync(source, 0o700);
            }
            const runtimeHome = path.join(sandbox.dir, 'container', 'tmp', 'propr-antigravity-home');
            const entrypoint = installEntrypoint(sandbox, 'antigravity-entrypoint.sh', [
                ['/tmp/propr-antigravity-home', runtimeHome],
                ['/home/node', sandbox.home],
            ], options.postTask ? options.postTask(sandbox, hostToken)
                : options.foreignOwner ? installForeignOwnerPostTask(sandbox, options.foreignOwner, source) : POST_TASK_HELPER);
            const env: NodeJS.ProcessEnv = {
                PATH: `${sandbox.bin}:${process.env.PATH}`,
                HOME: sandbox.home,
                GH_TOKEN: 'test-token',
                PROPR_EPHEMERAL_STATE: '1',
                PROPR_ANTIGRAVITY_SOURCE_CONFIG: source,
            };
            await body({ entrypoint, env, hostToken, ready, plantedLog, sandbox });
        } finally {
            fs.rmSync(sandbox.dir, { recursive: true, force: true });
        }
    }

    // As ProPR launches it: /bin/bash -lc 'exec agy ...' propr-antigravity, minus the login shell that would reset PATH.
    const command = ['/bin/bash', '-c', 'set -e\nexec fake-agy "$@"', 'propr-antigravity', '--model', 'm'];

    test('a normal exit writes the refreshed token back and keeps the task status', async () => {
        await withAntigravity(async ({ entrypoint, env, hostToken, ready, plantedLog }) => {
            const result = await runEntrypoint(entrypoint, command, { ...env, PROPR_TEST_EXIT: '3' }, ready);
            assert.equal(result.code, 3, result.stderr);
            assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_TOKEN_2);
            assert.equal(fs.statSync(hostToken).mode & 0o777, 0o600);
            assert.doesNotMatch(result.stderr, /Warning: could not/);
            assert.deepEqual(plantedRuns(plantedLog), [], 'post-task steps ran programs the task planted on PATH');
            assert.deepEqual(fs.readdirSync(path.dirname(hostToken)).filter(name => name.includes('propr-tmp')), [], 'no temp file left behind');
        });
    });

    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        test(`forwards ${signal} to agy and still writes the refreshed token back`, async () => {
            await withAntigravity(async ({ entrypoint, env, hostToken, ready, plantedLog }) => {
                const result = await runEntrypoint(entrypoint, command, { ...env, PROPR_TEST_HANG: ready }, ready, signal);
                assertStopped(result, signal);
                assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_TOKEN_2);
                assert.equal(fs.statSync(hostToken).mode & 0o777, 0o600);
                assert.deepEqual(plantedRuns(plantedLog), []);
            });
        });
    }

    test('refuses a state file the task replaced with a symlink, and exports the transcript without writing through a planted link', async () => {
        await withAntigravity(async ({ entrypoint, env, hostToken, ready, plantedLog, sandbox }) => {
            const secret = path.join(sandbox.dir, 'not-for-the-host');
            fs.writeFileSync(secret, 'secret');
            const transcriptDir = path.join(sandbox.dir, 'transcript');
            fs.mkdirSync(transcriptDir);
            const transcript = path.join(transcriptDir, 'transcript.jsonl');
            const victim = path.join(sandbox.dir, 'victim');
            fs.writeFileSync(victim, 'untouched');
            const runtimeToken = `"$HOME/.gemini/${tokenPath}"`;
            const logs = '"$HOME/.gemini/antigravity-cli/brain/conversation/.system_generated/logs"';
            const result = await runEntrypoint(entrypoint, command, {
                ...env,
                PROPR_ANTIGRAVITY_TRANSCRIPT_PATH: transcript,
                PROPR_TEST_TASK_EXTRA: [
                    `rm -f ${runtimeToken}; ln -s ${JSON.stringify(secret)} ${runtimeToken}`,
                    `mkdir -p ${logs}; printf '{"step":1}\\n' > ${logs}/transcript.jsonl`,
                    `ln -s ${JSON.stringify(victim)} ${JSON.stringify(transcript)}`,
                ].join('; '),
            }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_TOKEN_1, 'the host keeps its token');
            assert.match(result.stderr, /Warning: could not sync refreshed Antigravity state file antigravity-cli\/antigravity-oauth-token/);
            assert.equal(fs.lstatSync(transcript).isFile(), true, 'the planted link is replaced');
            assert.equal(fs.readFileSync(transcript, 'utf8'), '{"step":1}\n');
            assert.equal(fs.statSync(transcript).mode & 0o777, 0o644);
            assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');
            assert.deepEqual(plantedRuns(plantedLog), []);
        });
    });
    // The host store belongs to another UID than node's and is private (0700
    // directories, 0600 token), as for an operator whose server user is not
    // UID 1000. The write-back keeps root's rights for the final write only.
    for (const signal of [undefined, 'SIGTERM'] as const) {
        test(`${signal ? `after ${signal}, ` : ''}writes the refreshed token back to a private store owned by another UID, keeping its owner, group and mode`, async () => {
            await withAntigravity(async ({ entrypoint, env, hostToken, ready, plantedLog, sandbox }) => {
                const result = await runEntrypoint(entrypoint, command, signal ? { ...env, PROPR_TEST_HANG: ready } : env, ready, signal);
                if (signal) assertStopped(result, signal); else assert.equal(result.code, 0, result.stderr);
                assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_TOKEN_2);
                const calls = ownerCalls(sandbox);
                const tokenCalls = calls.filter(call => String(call[1]).startsWith('antigravity-oauth-token'));
                assert.deepEqual(tokenCalls.filter(call => call[0] !== 'replace').map(call => [call[0], call.slice(2)]), [['fchown', [FOREIGN_ID, FOREIGN_ID]]],
                    `ownership set once, on the temporary file's descriptor: ${JSON.stringify(calls)}`);
                assert.match(String(tokenCalls[0][1]), /^antigravity-oauth-token\.propr-tmp-/);
                assert.deepEqual(tokenCalls.at(-1), ['replace', 'antigravity-oauth-token', true, 0o600], 'replaced from the same directory with the original mode');
                assert.equal(calls.filter(call => call[0] === 'chown' || call[0] === 'lchown').length, 0, 'nothing is chowned by path');
                assert.equal(fs.statSync(hostToken).mode & 0o7777, 0o600);
                assert.equal(fs.statSync(path.dirname(hostToken)).mode & 0o7777, 0o700, 'the store directory mode is untouched');
                assert.deepEqual(fs.readdirSync(path.dirname(hostToken)).filter(name => name.includes('propr-tmp')), []);
                assert.doesNotMatch(result.stderr, /Warning: could not/);
                assert.deepEqual(plantedRuns(plantedLog), []);
            }, { foreignOwner: FOREIGN_ID });
        });
    }

    test('a host login during the run wins over the refreshed token', async () => {
        await withAntigravity(async ({ entrypoint, env, hostToken, ready }) => {
            const result = await runEntrypoint(entrypoint, command, {
                ...env, PROPR_TEST_TASK_EXTRA: `printf '%s' '${AGY_HOST_LOGIN}' > ${JSON.stringify(hostToken)}`,
            }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_HOST_LOGIN);
            assert.match(result.stderr, /Antigravity host token changed during the run/);
            assert.deepEqual(fs.readdirSync(path.dirname(hostToken)).filter(name => name.includes('propr-tmp')), []);
        });
    });

    test('a run that did not refresh leaves the host token file untouched', async () => {
        await withAntigravity(async ({ entrypoint, env, hostToken, ready }) => {
            const before = fs.statSync(hostToken);
            const result = await runEntrypoint(entrypoint, command, {
                ...env, PROPR_TEST_TASK_EXTRA: `printf '%s' '${AGY_TOKEN_1}' > "$HOME/.gemini/${tokenPath}"`,
            }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_TOKEN_1);
            assert.equal(fs.statSync(hostToken).ino, before.ino, 'not replaced');
        });
    });

    test('a token change that is no genuine refresh keeps the host token, with one warning naming the rule', async () => {
        await withAntigravity(async ({ entrypoint, env, hostToken, ready, plantedLog }) => {
            const before = fs.statSync(hostToken);
            // The task swaps in another refresh token but keeps the access token.
            const forged = JSON.stringify({ ...JSON.parse(AGY_TOKEN_1), refresh_token: '1//another-account' });
            const result = await runEntrypoint(entrypoint, command, {
                ...env, PROPR_TEST_TASK_EXTRA: `printf '%s' '${forged}' > "$HOME/.gemini/${tokenPath}"`,
            }, ready);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_TOKEN_1);
            assert.equal(fs.statSync(hostToken).ino, before.ino, 'not replaced');
            assert.deepEqual(result.stderr.split('\n').filter(line => line.startsWith('Warning:') && !line.includes('Running as UID')),
                ['Warning: not writing Antigravity OAuth credentials back for Google: access_token did not change, so the change does not look like a token refresh. The host keeps its previous login.']);
            assert.deepEqual(plantedRuns(plantedLog), []);
        });
    });

    // A host login lands while the container starts, just before or just after
    // the token is imported: the baseline is always the imported token.
    for (const when of ['before', 'after'] as const) {
        test(`a host login just ${when} the startup import: the baseline is the imported token`, async () => {
            await withAntigravity(async ({ entrypoint, env, hostToken, ready, sandbox }) => {
                const imported = path.join(sandbox.dir, 'imported-token');
                const result = await runEntrypoint(entrypoint, command, { ...env, PROPR_TEST_IMPORTED: imported }, ready);
                assert.equal(result.code, 0, result.stderr);
                if (when === 'before') {
                    // agy refreshed the new login it was given: the refresh is kept.
                    assert.equal(fs.readFileSync(imported, 'utf8'), AGY_HOST_LOGIN);
                    assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_TOKEN_2);
                } else {
                    // agy refreshed the older login: the newer host login wins.
                    assert.equal(fs.readFileSync(imported, 'utf8'), AGY_TOKEN_1);
                    assert.equal(fs.readFileSync(hostToken, 'utf8'), AGY_HOST_LOGIN);
                    assert.match(result.stderr, /Antigravity host token changed during the run/);
                }
            }, { postTask: (sandbox, hostToken) => installHostLoginPostTask(sandbox, tokenPath, hostToken, AGY_HOST_LOGIN, when) });
        });
    }
});
