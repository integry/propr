/**
 * Exercise the real Sprite OpenSSH configuration and reverse-forward/reset
 * logic without claiming the runner's 39022/39080 listeners or signalling
 * runner processes. Root/nightly exercises the production fixed ports in
 * its own loopback and /proc; non-root PR CI exercises the same real sshd,
 * transport and reset logic with owned ports and a child subreaper.
 */
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SPRITES_MCP_FORWARD_PORT, SPRITES_MCP_SSHD_PORT } from '../packages/core/src/agents/runtime/sprites/spritesMcpForwardConfig.ts';

const sshdPath = [process.env.PROPR_TEST_SSHD, '/usr/sbin/sshd'].find(candidate => candidate && spawnSync(candidate, ['-V']).error === undefined
    && /OpenSSH/.test(spawnSync(candidate, ['-V'], { encoding: 'utf8' }).stderr));
const skip = !sshdPath && 'OpenSSH sshd is not installed (set PROPR_TEST_SSHD)';
const run = promisify(execFile);
// Root nightly can exercise the exact production ports and unrestricted
// reset helper inside private kernel namespaces. Hosted/non-root PR runners
// may forbid user namespaces (Ubuntu AppArmor); use an unprivileged,
// owned-port/subreaper fixture rather than weakening host isolation.
// Developers with user namespace support can also verify the exact mode.
const namespaced = process.getuid?.() === 0 || process.env.PROPR_TEST_SSHD_ISOLATION === 'namespace';

// StrictModes checks every ancestor of authorized_keys, not just the two
// directories we create. Keep /run when safe; a group-writable /run (0775)
// rejects even the correct key. Never chmod a runner directory or follow links.
function fixtureParent(): string {
    if (process.geteuid?.() !== 0) return os.homedir();
    const safeDir = (dir: string) => {
        const info = fs.lstatSync(dir, { throwIfNoEntry: false });
        // The unprivileged daemon must also be able to traverse the path.
        return info?.isDirectory() && info.uid === 0 && (info.mode & 0o022) === 0 && (info.mode & 0o001) !== 0;
    };
    if (safeDir('/')) {
        if (safeDir('/run')) return '/run';
        if (safeDir('/var') && safeDir('/var/cache')) {
            process.stderr.write('sshd fixture: /run unsuitable for StrictModes; staging under /var/cache\n');
            return '/var/cache';
        }
    }
    throw new Error('sshd fixture: neither /run nor /var/cache has a safe root-owned path for StrictModes');
}
// Network/PID namespaces do not isolate the filesystem. The parent owns
// this directory so killing the namespace init cannot strand fixture keys.
async function withFixtureRoot<T>(launch: (root: string) => Promise<T>): Promise<T> {
    const root = fs.mkdtempSync(path.join(fixtureParent(), '.propr-mcp-sshd-'));
    try {
        if (process.geteuid?.() === 0) fs.chmodSync(root, 0o711);
        return await launch(root);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// A waiting util-linux unshare wrapper may ignore SIGTERM. Killing that
// exact wrapper with SIGKILL triggers --kill-child and tears down its PID ns.
function runNamespace(args: string[], options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout: number }) {
    const userNamespace = process.getuid!() === 0 ? [] : ['--user', '--map-root-user'];
    const { signal, ...execOptions } = options;
    const launched = run('unshare', [...userNamespace, '--net', '--pid', '--fork', '--kill-child', '--mount-proc', '--', ...args], {
        ...execOptions, killSignal: 'SIGKILL',
    });
    // execFile's AbortSignal path can signal SIGTERM instead of killSignal and
    // reject before exit. Handle cancellation on this exact child explicitly.
    const cancel = () => launched.child.kill('SIGKILL');
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    const closed = new Promise<void>(resolve => launched.child.once('close', resolve));
    return Object.assign(launched.finally(async () => {
        await closed;
        signal?.removeEventListener('abort', cancel);
    }), { child: launched.child });
}

// OpenSSH creates per-connection sessions that can escape process groups.
// A non-root subreaper adopts those fixture descendants and kills/reaps only
// its own children. Closing its stdin cancels the fixture or signals parent
// death, without requiring namespaces, sudo, host pkill or PID guessing.
function runLocal(args: string[], options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout: number }) {
    const supervisor = fileURLToPath(new URL('./helpers/sshd_fixture_supervisor.py', import.meta.url));
    const child = spawn('python3', [supervisor, ...args], { env: options.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = { stdout: '', stderr: '' };
    let stopped = '';
    function cancel(reason: string) {
        if (stopped || child.exitCode !== null || child.signalCode !== null) return;
        stopped = reason;
        child.stdin.end();
    }
    const timer = setTimeout(() => cancel('timeout'), options.timeout);
    const abort = () => cancel('abort');
    const capture = (name: keyof typeof output) => (chunk: Buffer) => {
        const limit = 1024 * 1024;
        if (output[name].length + chunk.length > limit) cancel('output limit');
        output[name] = (output[name] + chunk.toString()).slice(0, limit);
    };
    child.stdout.on('data', capture('stdout'));
    child.stderr.on('data', capture('stderr'));
    child.stdin.on('error', () => {}); // supervisor may finish before a cancellation
    const settled = new Promise<typeof output>((resolve, reject) => {
        let spawnError: Error | undefined;
        child.once('error', error => { spawnError = error; });
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', abort);
            if (spawnError) reject(spawnError);
            else if (code !== 0 || stopped) reject(Object.assign(
                new Error(`fixture ${stopped || signal || 'exit ' + code}`), output));
            else resolve(output);
        });
    });
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
    return Object.assign(settled, { child });
}

function runFixture(args: string[], options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout: number }) {
    return namespaced ? runNamespace(args, options) : runLocal(args, options);
}

// Read only the one disposable wrapper's namespace child from host /proc.
function namespaceChild(wrapperPid: number): number | undefined {
    try {
        const pid = Number(fs.readFileSync(`/proc/${wrapperPid}/task/${wrapperPid}/children`, 'utf8').trim());
        return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
    } catch { return undefined; }
}

function processIdentity(pid: number): { state: string; start: string; parent: number; group: number } | undefined {
    try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return { state: fields[0], start: fields[19], parent: Number(fields[1]), group: Number(fields[2]) };
    } catch { return undefined; }
}

async function waitFor<T>(read: () => T | undefined, failure: string): Promise<T> {
    const deadline = Date.now() + 2_000;
    do {
        const value = read();
        if (value !== undefined) return value;
        await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    throw new Error(failure);
}

for (const stop of ['timeout', 'abort'] as const) test(`parent reaps its disposable ${namespaced ? 'namespace' : 'subreaper'} and removes scratch on ${stop}`, { skip }, async () => {
    assert.equal(process.platform, 'linux');
    let scratch: string | undefined;
    const controller = new AbortController();
    await withFixtureRoot(async root => {
        scratch = root;
        const ready = path.join(root, 'fixture-artifact');
        // No network access or sshd. Exercise termination of the namespace
        // init, or an escaped setsid child of the local fixture.
        const code = namespaced ? 'printf synthetic > "$1"; exec sleep 60'
            : 'setsid sleep 60 & child=$!; printf "%s" "$child" > "$1"; wait "$child"';
        const launched = runFixture(['/bin/sh', '-eu', '-c', code, 'fixture', ready], {
            signal: controller.signal, timeout: stop === 'timeout' ? 4_000 : 60_000,
        });
        const settled = launched.then(() => undefined, error => error);
        try {
            const wrapperPid = launched.child.pid!;
            const childPid = await waitFor(() => {
                if (!fs.existsSync(ready)) return;
                if (namespaced) return namespaceChild(wrapperPid);
                const pid = Number(fs.readFileSync(ready, 'utf8'));
                if (pid <= 0 || !Number.isSafeInteger(pid)) return;
                const actual = processIdentity(pid);
                return actual && actual.group === pid && processIdentity(actual.parent)?.parent === wrapperPid ? pid : undefined;
            }, 'fixture child did not create its artifact');
            const child = processIdentity(childPid);
            assert.ok(child, 'fixture child is initially alive');
            if (stop === 'abort') controller.abort();
            const error = await Promise.race([settled, new Promise<never>((_, reject) => {
                const guard = setTimeout(() => reject(new Error('fixture did not terminate after timeout/abort')), 5_000);
                guard.unref();
            })]);
            assert.ok(error instanceof Error, 'termination rejects the command');
            if (namespaced) assert.equal(launched.child.signalCode, 'SIGKILL');
            else assert.equal(launched.child.exitCode, 124, 'subreaper acknowledged cancellation after cleanup');
            await waitFor(() => {
                const current = processIdentity(childPid);
                return !current || current.start !== child.start || (namespaced && current.state === 'Z') ? true : undefined;
            }, 'fixture child survived wrapper termination');
        } finally {
            // Fail safely if the regression returns: kill only our own wrapper.
            if (launched.child.exitCode === null && launched.child.signalCode === null && launched.child.pid) {
                if (namespaced) launched.child.kill('SIGKILL');
                else launched.child.stdin?.end();
            }
            await settled;
        }
    });
    assert.ok(scratch);
    assert.equal(fs.existsSync(scratch), false);
});

// The exact root/nightly fixture uses its own network/PID namespace. The
// non-root fixture below remaps only endpoints, owns its subreaper, and
// never calls this privileged namespace setup or the host-wide reset sweep.
const setup = [
    'network=$(readlink /proc/self/ns/net)',
    'pid=$(readlink /proc/self/ns/pid)',
    'init_pid=$(readlink /proc/1/ns/pid)',
    '[ "$network" != "$1" ]',
    '[ "$pid" != "$2" ]',
    '[ "$init_pid" = "$pid" ]',
    'ip link set lo up',
    // No veth endpoint leaves the namespace. Preserve the real negative
    // assertion that sshd cannot be reached on a non-loopback local address.
    'ip link add propr-test-eth type veth peer name propr-test-peer',
    'ip addr add 192.0.2.1/32 dev propr-test-eth',
    'ip link set propr-test-eth up',
    'ip link set propr-test-peer up',
    // Reserve fixed listeners (and the intentionally denied adjacent port)
    // from automatic ephemeral allocation by the API, proxy or TCP clients.
    // ip_local_reserved_ports is per network namespace, never the host here.
    'printf "%s\\n" "$3" > /proc/sys/net/ipv4/ip_local_reserved_ports',
    'shift 3',
    'exec "$@"',
].join('\n');

for (const [scenario, name] of [
    ['security', 'real sshd: loopback only, key only, and nothing but the one remote listener'],
    ['forward', 'real sshd: the forward carries streamed MCP responses through the proxy, reconnects and tears down'],
] as const) {
    test(name, { skip }, async t => {
        assert.equal(process.platform, 'linux', 'the real OpenSSH fixture requires Linux /proc');
        const parentNetwork = fs.readlinkSync('/proc/self/ns/net');
        const parentPid = fs.readlinkSync('/proc/self/ns/pid');
        const reserved = [SPRITES_MCP_SSHD_PORT, SPRITES_MCP_FORWARD_PORT, SPRITES_MCP_FORWARD_PORT + 1].join(',');
        const uid = process.getuid!();
        const gid = process.getgid!();
        // Non-root Linux developers get CAP_NET_ADMIN in a temporary user
        // namespace for setup, then remap back to their own UID/GID before
        // launching sshd so PermitRootLogin and StrictModes are unchanged.
        const unprivileged = uid === 0 ? [] : ['unshare', '--user', `--map-user=${uid}`, `--map-group=${gid}`, '--'];
        const fixture = fileURLToPath(new URL('./helpers/spritesMcpForwardOpenSshFixture.ts', import.meta.url));
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT; // nested node:test emits its own TAP, not the parent's IPC protocol
        let result: { stdout: string; stderr: string } | undefined;
        // A bound reservation is handed to sshd at the last possible moment;
        // a competing bind can still win that narrow race. Retry only an
        // explicitly diagnosed initial bind collision, never another failure.
        for (let attempt = 0; attempt < (namespaced ? 1 : 3); attempt++) {
            try {
                result = await withFixtureRoot(root => {
                    const command = [process.execPath, '--test-reporter=tap', '--import', 'tsx', fixture,
                        scenario, sshdPath!, parentNetwork, parentPid, root, namespaced ? 'namespace' : 'local'];
                    return runFixture(namespaced ? [
                        '/bin/sh', '-eu', '-c', setup, 'propr-sshd-fixture', parentNetwork, parentPid, reserved, ...unprivileged, ...command,
                    ] : command, { env, signal: t.signal, timeout: 60_000 });
                });
                break;
            } catch (failure) {
                const error = failure as Error & { stdout?: string; stderr?: string };
                if (error.stdout) t.diagnostic(error.stdout);
                if (error.stderr) t.diagnostic(error.stderr);
                if (namespaced || attempt === 2 || t.signal.aborted || !/^\s*name: 'FixtureInitialBindCollision'\s*$/m.test(error.stdout ?? '')) throw error;
            }
        }
        assert.ok(result);
        const { stdout, stderr } = result;
        // Do not turn a child with zero executed tests into a successful test.
        assert.match(stdout, /^# pass 1$/m, stdout + stderr);
        assert.match(stdout, /^# fail 0$/m, stdout + stderr);
        assert.match(stdout, /^# skipped 0$/m, stdout + stderr);
    });
}
