/**
 * Child of spritesMcpForwardOpenSsh.test.ts. In the exact namespace mode,
 * sshd uses the actual Sprite endpoints and only AllowUsers is adjusted.
 * Non-root hosted mode retains the real sshd and protocol, substituting
 * only fixture-owned ports and using a subreaper for isolated cleanup.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import ssh2 from 'ssh2';
import { generateSpritesMcpKeyPair, SpritesMcpForward } from '../../packages/core/src/agents/runtime/sprites/spritesMcpForward.ts';
import {
    SPRITES_MCP_FORWARD_PORT, SPRITES_MCP_FORWARD_SCRIPT, SPRITES_MCP_FORWARD_USER, SPRITES_MCP_SSHD_PORT, spritesMcpAuthorizedKey, spritesMcpSshdConfig,
} from '../../packages/core/src/agents/runtime/sprites/spritesMcpForwardConfig.ts';
import { fixtureUid, fixtureGid, rootRunner, unprivileged } from './unprivilegedFixture.js';
import { FakeSprite } from './fakeSprites.ts';

const [scenario, sshdPath, parentNetwork, parentPid, root, mode] = process.argv.slice(2);
const namespaced = mode === 'namespace';
const supervisor = Number(process.env.PROPR_TEST_SSHD_SUPERVISOR);
assert.ok(namespaced || mode === 'local', 'choose fixture isolation mode');
function parentOf(pid: number): number {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
}
assert.ok(scenario === 'security' || scenario === 'forward', 'select a real OpenSSH fixture scenario');
assert.ok(sshdPath && parentNetwork && parentPid && root, 'launch through the isolated OpenSSH fixture');
if (namespaced) {
    assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), parentNetwork, 'the fixture must run in a private network namespace');
    assert.notEqual(fs.readlinkSync('/proc/self/ns/pid'), parentPid, 'the fixture must run in a private PID namespace');
    assert.equal(fs.readlinkSync('/proc/1/ns/pid'), fs.readlinkSync('/proc/self/ns/pid'), 'the fixture must have its own /proc');
} else {
    assert.equal(rootRunner, false, 'host fixture may not run with root privileges');
    assert.ok(Number.isSafeInteger(supervisor) && supervisor > 0, 'host fixture must have an owning subreaper');
    assert.equal(process.ppid, supervisor, 'host fixture must be a direct child of its subreaper');
}
assert.ok(path.isAbsolute(root) && fs.lstatSync(root).isDirectory(), 'the parent must provide a scratch directory');
// PermitRootLogin stays off, including on self-hosted root runners.
const me = rootRunner ? 'nobody' : os.userInfo().username;
// Linux OpenSSH checks the login account even with AuthenticationMethods
// publickey. A system nobody account may be locked on the runner. Give only
// these fixture processes an isolated NSS files view, without changing any
// host account, opening password auth, or altering the production config.
function sshdCommand(...args: string[]): [string, string[]] {
    const command = unprivileged(sshdPath!, ...args);
    if (!rootRunner) return command;
    return ['/usr/bin/unshare', ['--mount', '--propagation', 'private', '--', '/bin/sh', '-eu', '-c', [
        'mount --bind "$1" /etc/passwd',
        'if [ -f /etc/shadow ]; then mount --bind "$2" /etc/shadow; fi',
        'shift 2',
        'exec "$@"',
    ].join('\n'), 'propr-test-sshd', path.join(root, 'passwd'), path.join(root, 'shadow'), command[0], ...command[1]]];
}

function stageFixtureIdentity() {
    // Random non-crypt value: it is not a valid password hash, but has none
    // of OpenSSH's platform-specific locked-account prefixes. Never copy
    // host shadow entries. Password and interactive auth remain disabled.
    const marker = randomBytes(32).toString('hex');
    const entries = fs.readFileSync('/etc/passwd', 'utf8').split('\n').map(line => {
        const fields = line.split(':');
        if (fields[0] !== me) return line;
        assert.equal(Number(fields[2]), fixtureUid);
        assert.equal(Number(fields[3]), fixtureGid);
        fields[1] = marker;
        return fields.join(':');
    });
    assert.ok(entries.some(line => line.startsWith(`${me}:${marker}:`)), 'local fixture account is missing');
    fs.writeFileSync(path.join(root, 'passwd'), entries.join('\n'), { mode: 0o444 });
    fs.writeFileSync(path.join(root, 'shadow'), `${me}:${marker}:1:0:99999:7:::\n`, { mode: 0o444 });
}

// Hosted/non-root CI: bind random high loopback ports before handoff. No
// fixed production ports are claimed, even briefly, and other candidate
// fixtures cannot select the reserved ports. The root namespace mode uses
// the production constants directly, including the actual script's port.
let sshdPort = SPRITES_MCP_SSHD_PORT;
let forwardPort = SPRITES_MCP_FORWARD_PORT;
let deniedPort = SPRITES_MCP_FORWARD_PORT + 1;
const reservations = new Map<number, net.Server>();
async function reservePort(): Promise<number> {
    for (let attempt = 0; attempt < 30; attempt++) {
        const port = randomInt(49152, 65536);
        if (reservations.has(port)) continue;
        const server = net.createServer(socket => socket.destroy());
        try {
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, '127.0.0.1', resolve);
            });
            reservations.set(port, server);
            return port;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
        }
    }
    throw new Error('Could not reserve a fixture-only loopback port');
}
function releasePort(port: number): Promise<void> {
    const server = reservations.get(port);
    if (!server) return Promise.resolve();
    reservations.delete(port);
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
class FixtureInitialBindCollision extends Error {
    constructor(detail: string) { super(detail); this.name = 'FixtureInitialBindCollision'; }
}
function replaceExactly(text: string, from: string, to: string): string {
    assert.equal(text.split(from).length, 2, `expected one exact production endpoint ${from}`);
    return text.replace(from, to);
}
function remapEndpoints(dir: string, config: string) {
    if (namespaced) return config;
    const authorizedPath = path.join(dir, 'authorized_keys');
    fs.writeFileSync(authorizedPath, replaceExactly(fs.readFileSync(authorizedPath, 'utf8'),
        `permitlisten="127.0.0.1:${SPRITES_MCP_FORWARD_PORT}"`, `permitlisten="127.0.0.1:${forwardPort}"`));
    return replaceExactly(replaceExactly(config,
        `ListenAddress 127.0.0.1:${SPRITES_MCP_SSHD_PORT}\n`, `ListenAddress 127.0.0.1:${sshdPort}\n`),
        `PermitListen 127.0.0.1:${SPRITES_MCP_FORWARD_PORT}\n`, `PermitListen 127.0.0.1:${forwardPort}\n`);
}

let api: http.Server;
let apiPort = 0;
const daemons = new Set<ChildProcess>();
const daemonLogs = new WeakMap<ChildProcess, () => string>();
async function freshInitialCollision(readLog: () => string, offset: number): Promise<string | undefined> {
    const collision = `bind [127.0.0.1]:${forwardPort}: Address already in use`;
    const deadline = Date.now() + 2_000;
    do {
        const log = readLog().slice(offset);
        if (log.includes(collision)) return log;
        await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
}
async function initialForwardError(error: unknown, daemon: ChildProcess | undefined, logOffset = 0): Promise<unknown> {
    if (!namespaced && daemon) {
        // Only a real sshd listener-bind diagnostic justifies a fresh port
        // attempt. Other authentication, policy or reconnect errors fail.
        const readLog = daemonLogs.get(daemon);
        const collision = readLog && await freshInitialCollision(readLog, logOffset);
        if (collision) return new FixtureInitialBindCollision(collision);
    }
    return error;
}

/** An SSH request failure is not proof of policy denial: sshd may allow the
 * request and fail only when a peer happens to occupy its listener. Require
 * the exact requested endpoint's fresh server-side policy diagnostic. */
async function assertRemoteForwardDenied(daemon: ChildProcess, address: string, port: number,
    forwardIn: (address: string, port: number) => Promise<void>): Promise<void> {
    const readLog = daemonLogs.get(daemon);
    assert.ok(readLog);
    const offset = readLog().length;
    await assert.rejects(forwardIn(address, port), `no remote listener on ${address}:${port}`);
    const denial = ` to remote forward to host ${address} port ${port}, but the request was denied.`;
    const collision = `bind [127.0.0.1]:${port}: Address already in use`;
    // stderr and the SSH reply travel independently, so wait for the fresh
    // exact evidence rather than accepting a generic rejection or old log.
    for (let attempt = 0; attempt < 100; attempt++) {
        const log = readLog().slice(offset);
        if (log.split('\n').some(line => line.includes('Received request from ') && line.includes(denial))) return;
        if (!namespaced && log.includes(collision)) throw new FixtureInitialBindCollision(log);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`sshd did not report a policy denial for ${address}:${port}: ${readLog().slice(offset)}`);
}
function assertOwnedSessions(daemon: ChildProcess | undefined) {
    if (namespaced || !daemon?.pid) return;
    assert.equal(parentOf(daemon.pid), process.pid, 'the daemon is owned by this fixture');
    assert.ok(fs.readFileSync(`/proc/${daemon.pid}/task/${daemon.pid}/children`, 'utf8').trim(),
        'the active real sshd session is a child of the owned daemon');
}

// The hosted runner cannot safely signal sshd children by reusable numeric
// PID. It can still exercise the actual production port-state predicate:
// source the unchanged helper (definitions only), confirm the fixed port
// contract, then check the fixture's mapped listener without signalling
// any process. The exact namespace mode runs reset_sessions itself.
async function assertLocalListener(held: boolean) {
    const listenerHex = (port: number) => `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
    const script = [
        'source scripts/sprites-mcp-forward.sh',
        '[ "$forward_listener" = "$1" ] && declare -F reset_sessions >/dev/null || exit 2',
        'forward_listener="$2"',
        'if [ "$3" = held ]; then listener_held; exit $?; fi',
        'for _ in $(seq 1 30); do listener_held || exit 0; sleep 0.1; done',
        'exit 1',
    ].join('\n');
    const check = spawn('bash', ['-c', script, 'listener', listenerHex(SPRITES_MCP_FORWARD_PORT), listenerHex(forwardPort),
        held ? 'held' : 'released'], { stdio: 'ignore' });
    const code = await new Promise<number | null>((resolve, reject) => {
        check.once('error', reject);
        check.once('exit', resolve);
    });
    assert.equal(code, 0, held ? 'the half-open session really still holds the listener'
        : 'production listener_held confirms the actual fixture listener was released');
}

before(async () => {
    if (rootRunner && sshdPath) stageFixtureIdentity();
    if (!namespaced) {
        sshdPort = await reservePort();
        forwardPort = await reservePort();
        deniedPort = await reservePort();
    }
    api = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${req.method} ${req.url} ${req.headers.authorization}\n\n`);
        setTimeout(() => res.end('data: done\n\n'), 20);
    });
    await new Promise<void>(resolve => api.listen(0, '127.0.0.1', () => resolve()));
    apiPort = (api.address() as net.AddressInfo).port;
});
after(async () => {
    await Promise.all([...reservations.keys()].map(releasePort));
    for (const daemon of daemons) daemon.kill('SIGKILL');
    api?.closeAllConnections();
    api?.close();
});

// Only report fixed categories. A normal negative-control login also produces
// "Failed publickey", so that line alone is not evidence of a fixture problem.
function authDiagnostic(log: string): string | undefined {
    if (log.includes('not allowed because account is locked')) return 'fixture account is locked';
    if (log.includes('not allowed because shell ')) return 'fixture account shell is missing or not executable';
    if (log.includes('bad ownership or modes')) return 'StrictModes rejected key or directory ownership or permissions';
    if (log.includes('Could not open user') && log.includes('authorized_keys')) return 'fixture authorized_keys is unreadable';
    return undefined;
}

/** Prepare and validate the uploaded config, without releasing a port or
 * starting a daemon. Negative controls can exercise this exact preflight
 * safely, even if an assertion regresses. */
function prepareSshdConfig(dir: string): string[] {
    const configPath = path.join(dir, 'sshd_config');
    fs.writeFileSync(configPath, remapEndpoints(dir, fs.readFileSync(configPath, 'utf8')).replace(`AllowUsers ${SPRITES_MCP_FORWARD_USER}`, `AllowUsers ${me}`));
    fs.chmodSync(path.join(dir, 'host_key'), 0o600);
    fs.chmodSync(path.join(dir, 'authorized_keys'), 0o600);
    if (rootRunner) {
        // Keep the directory and config owned by the parent. Only the fixture
        // daemon needs to read its two ephemeral keys.
        fs.chmodSync(configPath, 0o644);
        for (const file of ['host_key', 'authorized_keys']) fs.chownSync(path.join(dir, file), fixtureUid, fixtureGid);
    }
    const debug = process.env.PROPR_TEST_SSHD_DEBUG;
    const configArgs = [...(debug ? ['-o', 'LogLevel=DEBUG1'] : []), '-f', configPath];
    const check = spawnSync(...sshdCommand('-t', ...configArgs), { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    if (!namespaced) {
        // Even a broken PermitListen policy must never make the real wildcard
        // negative control bind a non-loopback listener on the shared runner.
        // Plain -T does not evaluate Match clauses. Check the actual login,
        // peer and local listener, with both loopback host spellings. Refuse
        // UseDNS so a DNS-dependent Match cannot evade this fixed context.
        for (const host of ['127.0.0.1', 'localhost']) {
            const connection = `user=${me},host=${host},addr=127.0.0.1,laddr=127.0.0.1,lport=${sshdPort}`;
            const effective = spawnSync(...sshdCommand('-T', ...configArgs, '-C', connection), { encoding: 'utf8' });
            assert.equal(effective.status, 0, effective.stderr);
            const lines = effective.stdout.split('\n');
            assert.deepEqual(lines.filter(line => line.startsWith('gatewayports ')), ['gatewayports no'],
                'host fixture requires effective GatewayPorts no before starting sshd');
            assert.deepEqual(lines.filter(line => line.startsWith('usedns ')), ['usedns no'],
                'host fixture requires effective UseDNS no before starting sshd');
            assert.deepEqual(lines.filter(line => line.startsWith('listenaddress ')), [`listenaddress 127.0.0.1:${sshdPort}`],
                'host fixture requires exactly its reserved loopback ListenAddress before starting sshd');
        }
    }
    return configArgs;
}

/** Start sshd from a run directory holding the files the forward uploads. */
async function startSshd(dir: string): Promise<ChildProcess> {
    const debug = process.env.PROPR_TEST_SSHD_DEBUG;
    const configArgs = prepareSshdConfig(dir);
    // -d exits after one connection, so the first rejected key would end the test.
    await releasePort(sshdPort);
    const daemon = spawn(...sshdCommand('-D', '-e', ...configArgs), { stdio: ['ignore', 'ignore', 'pipe'] });
    daemons.add(daemon);
    if (!namespaced) assert.equal(parentOf(daemon.pid!), process.pid, 'sshd belongs to this fixture');
    daemon.once('exit', () => daemons.delete(daemon));
    let log = '';
    daemonLogs.set(daemon, () => log);
    let reported = false;
    daemon.stderr!.on('data', chunk => {
        log += chunk;
        if (debug) process.stderr.write(chunk);
        const reason = !reported && authDiagnostic(log);
        if (reason) {
            reported = true;
            process.stderr.write(`sshd fixture: ${reason}\n`);
        }
    });
    for (let attempt = 0; attempt < 100; attempt++) {
        if (log.includes('Server listening')) return daemon;
        if (daemon.exitCode !== null) break;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (!namespaced && log.includes(`Bind to port ${sshdPort} on 127.0.0.1 failed: Address already in use`)) {
        throw new FixtureInitialBindCollision(log);
    }
    throw new Error(`sshd did not start: ${log}`);
}

function stopSshd(daemon: ChildProcess) {
    return new Promise<void>(resolve => { if (daemon.exitCode !== null) resolve(); else { daemon.once('exit', () => resolve()); daemon.kill(); } });
}

function runDir(name: string) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { mode: 0o755 });
    if (rootRunner) fs.chmodSync(dir, 0o711);
    return dir;
}

function connect(key: string, options: Partial<ssh2.ConnectConfig> = {}): Promise<ssh2.Client> {
    return new Promise((resolve, reject) => {
        const client = new ssh2.Client();
        client.once('ready', () => resolve(client));
        client.once('error', reject);
        client.connect({ host: '127.0.0.1', port: sshdPort, username: me, privateKey: key, readyTimeout: 5000, ...options });
    });
}

if (scenario === 'security') test('real sshd: loopback only, key only, and nothing but the one remote listener', async () => {
    const dir = runDir('security');
    const host = generateSpritesMcpKeyPair();
    const key = generateSpritesMcpKeyPair();
    fs.writeFileSync(path.join(dir, 'host_key'), host.private);
    fs.writeFileSync(path.join(dir, 'authorized_keys'), spritesMcpAuthorizedKey(key.public));
    fs.writeFileSync(path.join(dir, 'sshd_config'), spritesMcpSshdConfig(dir));
    if (!namespaced) {
        // Real sshd's extended test mode only: none of these intentionally
        // unsafe synthetic configs can ever be started by the negative test.
        // A Match override is invisible to plain -T and an additional
        // ListenAddress can coexist with the expected remapped address.
        // The socket reply can precede stderr under load. A delayed fresh
        // collision must be recognized, but an older identical diagnostic
        // or a new diagnostic for another port must never cause a retry.
        let syntheticLog = `stale bind [127.0.0.1]:${forwardPort}: Address already in use\n`;
        const logOffset = syntheticLog.length;
        syntheticLog += `bind [127.0.0.1]:${deniedPort}: Address already in use\n`;
        const delayed = setTimeout(() => {
            syntheticLog += `fresh bind [127.0.0.1]:${forwardPort}: Address already in use\n`;
        }, 80);
        try {
            const fresh = await freshInitialCollision(() => syntheticLog, logOffset);
            assert.ok(fresh?.includes('fresh bind') && !fresh.includes('stale bind'), 'waited for the delayed exact diagnostic');
        } finally { clearTimeout(delayed); }
        const unrelatedOffset = syntheticLog.length;
        syntheticLog += `bind [127.0.0.1]:${deniedPort}: Address already in use\n`;
        assert.equal(await freshInitialCollision(() => syntheticLog, unrelatedOffset), undefined,
            'old or other-port diagnostics never authorize collision retries');

        const rejectedConfigs = [
            ['match-user', `Match User ${me}\n    GatewayPorts yes\n`, /effective GatewayPorts no/],
            ['match-local-port', `Match LocalPort ${sshdPort}\n    GatewayPorts clientspecified\n`, /effective GatewayPorts no/],
            ['match-local-host', 'Match Host localhost\n    GatewayPorts yes\n', /effective GatewayPorts no/],
            ['extra-listener', `ListenAddress 0.0.0.0:${sshdPort}\n`, /exactly its reserved loopback ListenAddress/],
            ['dns-context', 'UseDNS yes\n', /effective UseDNS no/],
        ] as const;
        for (const [name, extra, message] of rejectedConfigs) {
            const invalidDir = runDir(name);
            fs.writeFileSync(path.join(invalidDir, 'host_key'), host.private);
            fs.writeFileSync(path.join(invalidDir, 'authorized_keys'), spritesMcpAuthorizedKey(key.public));
            fs.writeFileSync(path.join(invalidDir, 'sshd_config'), spritesMcpSshdConfig(invalidDir) + extra);
            assert.throws(() => prepareSshdConfig(invalidDir), message);
            assert.ok(reservations.get(sshdPort)?.listening, 'unsafe preflight never releases its reservation');
            assert.equal(daemons.size, 0, 'unsafe preflight never starts a daemon');
        }
    }
    const daemon = await startSshd(dir);
    try {
        // Bound to loopback: no other local address reaches it.
        const external = Object.values(os.networkInterfaces()).flat().find(address => address && address.family === 'IPv4' && !address.internal);
        if (namespaced) assert.ok(external, 'the private namespace has a non-loopback negative-control address');
        // In the shared networking stack, 127.0.0.2 is always another local
        // address; do not send traffic to external interfaces on the runner.
        const otherAddress = namespaced ? external!.address : '127.0.0.2';
        await assert.rejects(new Promise((resolve, reject) => {
            const socket = net.connect(sshdPort, otherAddress, () => { socket.destroy(); resolve(undefined); });
            socket.once('error', reject);
        }), /ECONNREFUSED/);
        // Another key, a password or keyboard-interactive login are all refused.
        await assert.rejects(connect(generateSpritesMcpKeyPair().private), /authentication methods failed|Too many authentication failures/);
        await assert.rejects(connect(undefined as never, { password: 'x', tryKeyboard: true }), /authentication methods failed|Too many authentication failures/);
        const client = await connect(key.private);
        try {
            const forwardIn = (address: string, port: number) => new Promise<void>((resolve, reject) => client.forwardIn(address, port, error => error ? reject(error) : resolve()));
            // Deliberately keep our own reservation on the permitted port
            // for one local negative control. A bind collision rejects the
            // SSH request, but must never count as a policy denial. The same
            // endpoint succeeds below once our reservation has been released.
            if (!namespaced) await assert.rejects(assertRemoteForwardDenied(daemon, '127.0.0.1', forwardPort, forwardIn),
                { name: 'FixtureInitialBindCollision' });
            await releasePort(forwardPort);
            await releasePort(deniedPort);
            await assertRemoteForwardDenied(daemon, '0.0.0.0', forwardPort, forwardIn);
            await assertRemoteForwardDenied(daemon, '127.0.0.1', deniedPort, forwardIn);
            await assert.rejects(new Promise<void>((resolve, reject) => client.forwardOut('127.0.0.1', 0, '127.0.0.1', apiPort, error => error ? reject(error) : resolve())),
                'no local (-L) forwarding into the Sprite');
            await assert.rejects(new Promise<void>((resolve, reject) => client.exec('id', (error, stream) => {
                if (error) return reject(error);
                stream.once('close', (code: number | null) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
            })), 'no sessions or commands');
            const initialLogOffset = daemonLogs.get(daemon)!().length;
            await forwardIn('127.0.0.1', forwardPort).catch(async error => { throw await initialForwardError(error, daemon, initialLogOffset); });
            assertOwnedSessions(daemon);
        } finally { client.end(); }
    } finally { await stopSshd(daemon); }
});

if (scenario === 'forward') test('real sshd: the forward carries streamed MCP responses through the proxy, reconnects and tears down', async t => {
    const dir = runDir('forward');
    if (!namespaced) {
        // Only adapt the fixture's wire endpoint at the final real ssh2
        // network boundary. A change to the production request is a failure.
        const realForwardIn = ssh2.Client.prototype.forwardIn;
        t.mock.method(ssh2.Client.prototype, 'forwardIn', function (this: ssh2.Client, address: string, port: number, callback?: ssh2.ClientForwardCallback) {
            assert.equal(address, '127.0.0.1');
            assert.equal(port, SPRITES_MCP_FORWARD_PORT);
            void releasePort(forwardPort).then(() => realForwardIn.call(this, address, forwardPort, callback), error => callback?.(error, forwardPort));
            return this;
        });
    }
    const sprite = new FakeSprite('real-sshd');
    let daemon: ChildProcess | undefined;
    let proxied = 0;
    let resets = 0;
    let releasedHalfOpen = false;
    const upstreams = new Set<net.Socket>();
    const halfOpenUpstreams = new Set<net.Socket>();
    const startFiles = sprite.execFile.bind(sprite);
    sprite.execFile = async (cmd: string, args: string[], options?: { signal?: AbortSignal }) => {
        if (cmd !== 'sudo' || args[1] !== SPRITES_MCP_FORWARD_SCRIPT) return startFiles(cmd, args, options);
        if (args[2] === 'start') {
            for (const name of ['host_key', 'authorized_keys']) fs.writeFileSync(path.join(dir, name), sprite.files.get(`${args[3]}/${name}`)!);
            const config = sprite.files.get(`${args[3]}/sshd_config`)!.toString();
            assert.equal(config, spritesMcpSshdConfig('/run/propr-mcp-forward'));
            fs.writeFileSync(path.join(dir, 'sshd_config'), config.replaceAll('/run/propr-mcp-forward', dir));
            daemon = await startSshd(dir);
        } else if (args[2] === 'reset-sessions') {
            // This must be the same actual reset action used on a Sprite.
            assert.deepEqual(args, ['-n', SPRITES_MCP_FORWARD_SCRIPT, 'reset-sessions']);
            assert.ok(daemon?.pid && daemon.exitCode === null && daemon.signalCode === null);
            if (namespaced) {
                // In the private PID/network namespace, run the exact shell
                // helper, including both the TERM/KILL and user-sweep passes.
                fs.writeFileSync(path.join(dir, 'sshd.pid'), `${daemon.pid}\n`);
                const reset = spawn('bash', ['-c', 'source scripts/sprites-mcp-forward.sh; run_dir="$1"; reset_sessions', 'reset', dir], { stdio: 'ignore' });
                const code = await new Promise<number | null>((resolve, reject) => {
                    reset.once('error', reject);
                    reset.once('exit', resolve);
                });
                assert.equal(code, 0, 'reset-sessions frees the forward listener');
            } else {
                // On an unprivileged shared network, model the remote reset
                // at the owned proxy boundary. Real sshd releases its real
                // stale remote listener when these connections close. Never
                // signal host processes by PID or by account.
                if (halfOpenUpstreams.size) {
                    for (const upstream of halfOpenUpstreams) {
                        assert.ok(upstreams.has(upstream) && !upstream.destroyed,
                            'the intentionally half-open connection survived up to the reset');
                    }
                    await assertLocalListener(true);
                }
                for (const upstream of upstreams) upstream.destroy();
                if (halfOpenUpstreams.size) {
                    assert.ok([...halfOpenUpstreams].every(upstream => upstream.destroyed),
                        'the reset closed the exact retained upstream handles');
                    halfOpenUpstreams.clear();
                    releasedHalfOpen = true;
                }
                await assertLocalListener(false);
            }
            resets++;
        } else if (daemon) await stopSshd(daemon);
        return { exitCode: 0, stdout: '', stderr: '' };
    };
    // Like the Sprites API proxy: a local listener whose connections reach 127.0.0.1:<sshd port> in the Sprite.
    const sockets = new Set<net.Socket>();
    const pairs: Array<{ socket: net.Socket; upstream: net.Socket }> = [];
    Object.assign(sprite, {
        proxyPort: async (_local: number, remote: number, remoteHost: string) => {
            assert.equal(remote, SPRITES_MCP_SSHD_PORT);
            assert.equal(remoteHost, '127.0.0.1');
            proxied++;
            const server = net.createServer(socket => {
                const upstream = net.connect(sshdPort, remoteHost);
                sockets.add(socket).add(upstream);
                upstreams.add(upstream);
                upstream.once('close', () => upstreams.delete(upstream));
                pairs.push({ socket, upstream });
                socket.pipe(upstream).pipe(socket);
                socket.on('error', () => upstream.destroy());
                upstream.on('error', () => socket.destroy());
            });
            await new Promise<void>(resolve => server.listen(0, 'localhost', () => resolve()));
            return Object.assign(new EventEmitter(), {
                localAddr: () => `localhost:${(server.address() as net.AddressInfo).port}`,
                close: () => server.close(),
            });
        },
    });
    const call = () => new Promise<string>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: forwardPort, path: '/api/mcp', headers: { Authorization: 'Bearer grant' } }, res => {
            let body = '';
            res.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => resolve(body));
        }).on('error', reject);
    });
    const forward = await SpritesMcpForward.start({
        sprite: sprite as never, user: me, signal: AbortSignal.timeout(30_000), onLost: () => assert.fail('lost'), retryDelayMs: 50,
        target: { protocol: 'http:', host: '127.0.0.1', port: apiPort, url: `http://127.0.0.1:${SPRITES_MCP_FORWARD_PORT}/api/mcp` },
    }).catch(async error => { throw await initialForwardError(error, daemon); });
    try {
        assert.equal(await call(), 'data: GET /api/mcp Bearer grant\n\ndata: done\n\n');
        assertOwnedSessions(daemon);
        for (const socket of sockets) socket.destroy();
        for (let attempt = 0; forward.connections < 2 && attempt < 200; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(forward.connections, 2);
        assert.equal(await call(), 'data: GET /api/mcp Bearer grant\n\ndata: done\n\n');
        assert.ok(proxied >= 2);
        assert.ok(resets >= 1, 'the reconnect reset stale sessions first');
        assert.equal(daemon?.exitCode, null, 'the reset kept the daemon running');
        // A half-open proxy path: the worker's side closes, but sshd's side stays open and silent, so
        // sshd keeps the stale session holding 127.0.0.1:39080 until its 10 s dead-peer timeout.
        for (const { socket, upstream } of pairs.splice(0)) {
            if (!namespaced && !upstream.destroyed) halfOpenUpstreams.add(upstream);
            socket.unpipe(upstream);
            upstream.unpipe(socket);
            socket.destroy();
        }
        if (!namespaced) assert.ok(halfOpenUpstreams.size > 0, 'the fixture retained a live upstream');
        const droppedAt = Date.now();
        for (let attempt = 0; forward.connections < 3 && attempt < 400; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(forward.connections, 3, 'the reconnect succeeds once the held port is released');
        assert.ok(Date.now() - droppedAt < 8_000, `reconnected before sshd's dead-peer timeout (${Date.now() - droppedAt} ms)`);
        assert.ok(resets >= 2);
        if (!namespaced) assert.ok(releasedHalfOpen, 'the reset released the genuinely retained upstream');
        assertOwnedSessions(daemon);
        assert.equal(await call(), 'data: GET /api/mcp Bearer grant\n\ndata: done\n\n');
    } finally { await forward.close(); }
    // close() does not wait for the remote stop; it runs in the background.
    await forward.remoteStop;
    assert.equal(daemon?.exitCode !== null || daemon?.signalCode !== null, true, 'the run sshd is stopped');
    // The per-connection sshd child closes the listener as the connection ends.
    let refused = '';
    for (let attempt = 0; attempt < 100 && !refused.includes('ECONNREFUSED'); attempt++) {
        // Probe without sending HTTP bytes: after teardown the port is no
        // longer owned by the fixture.
        refused = await new Promise<string>(resolve => {
            const socket = net.connect(forwardPort, '127.0.0.1', () => { socket.destroy(); resolve(''); });
            socket.once('error', (error: Error) => resolve(error.message));
        });
        if (!refused.includes('ECONNREFUSED')) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.match(refused, /ECONNREFUSED/);
});
