/**
 * Child of spritesMcpForwardOpenSsh.test.ts, in a disposable network and
 * PID namespace. sshd runs unprivileged, so it admits only the fixture user:
 * the test rewrites `AllowUsers`, and otherwise uses the actual Sprite config.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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

const [scenario, sshdPath, parentNetwork, parentPid] = process.argv.slice(2);
assert.ok(scenario === 'security' || scenario === 'forward', 'select a real OpenSSH fixture scenario');
assert.ok(sshdPath && parentNetwork && parentPid, 'launch through the isolated OpenSSH fixture');
assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), parentNetwork, 'the fixture must run in a private network namespace');
assert.notEqual(fs.readlinkSync('/proc/self/ns/pid'), parentPid, 'the fixture must run in a private PID namespace');
assert.equal(fs.readlinkSync('/proc/1/ns/pid'), fs.readlinkSync('/proc/self/ns/pid'), 'the fixture must have its own /proc');
// PermitRootLogin stays off, including on self-hosted root runners.
const me = rootRunner ? 'nobody' : os.userInfo().username;
// StrictModes checks every ancestor of authorized_keys, not just the two
// directories we create. Keep /run when safe; a group-writable /run (0775)
// rejects even the correct key. Never chmod a runner directory or follow links.
function fixtureParent(): string {
    if (!rootRunner || !sshdPath) return os.homedir();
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
const root = fs.mkdtempSync(path.join(fixtureParent(), '.propr-mcp-sshd-'));
if (rootRunner && sshdPath) fs.chmodSync(root, 0o711);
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

let api: http.Server;
let apiPort = 0;
const daemons = new Set<ChildProcess>();

before(async () => {
    if (rootRunner && sshdPath) stageFixtureIdentity();
    api = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${req.method} ${req.url} ${req.headers.authorization}\n\n`);
        setTimeout(() => res.end('data: done\n\n'), 20);
    });
    await new Promise<void>(resolve => api.listen(0, '127.0.0.1', () => resolve()));
    apiPort = (api.address() as net.AddressInfo).port;
});
after(() => {
    for (const daemon of daemons) daemon.kill('SIGKILL');
    api?.closeAllConnections();
    api?.close();
    fs.rmSync(root, { recursive: true, force: true });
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

/** Start sshd from a run directory holding the files the forward uploads. */
async function startSshd(dir: string): Promise<ChildProcess> {
    const configPath = path.join(dir, 'sshd_config');
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(`AllowUsers ${SPRITES_MCP_FORWARD_USER}`, `AllowUsers ${me}`));
    fs.chmodSync(path.join(dir, 'host_key'), 0o600);
    fs.chmodSync(path.join(dir, 'authorized_keys'), 0o600);
    if (rootRunner) {
        // Keep the directory and config owned by the parent. Only the fixture
        // daemon needs to read its two ephemeral keys.
        fs.chmodSync(configPath, 0o644);
        for (const file of ['host_key', 'authorized_keys']) fs.chownSync(path.join(dir, file), fixtureUid, fixtureGid);
    }
    const check = spawnSync(...sshdCommand('-t', '-f', configPath), { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    // -d exits after one connection, so the first rejected key would end the test.
    const debug = process.env.PROPR_TEST_SSHD_DEBUG;
    const daemon = spawn(...sshdCommand('-D', '-e', ...(debug ? ['-o', 'LogLevel=DEBUG1'] : []), '-f', configPath), { stdio: ['ignore', 'ignore', 'pipe'] });
    daemons.add(daemon);
    daemon.once('exit', () => daemons.delete(daemon));
    let log = '';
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
        client.connect({ host: '127.0.0.1', port: SPRITES_MCP_SSHD_PORT, username: me, privateKey: key, readyTimeout: 5000, ...options });
    });
}

if (scenario === 'security') test('real sshd: loopback only, key only, and nothing but the one remote listener', async () => {
    const dir = runDir('security');
    const host = generateSpritesMcpKeyPair();
    const key = generateSpritesMcpKeyPair();
    fs.writeFileSync(path.join(dir, 'host_key'), host.private);
    fs.writeFileSync(path.join(dir, 'authorized_keys'), spritesMcpAuthorizedKey(key.public));
    fs.writeFileSync(path.join(dir, 'sshd_config'), spritesMcpSshdConfig(dir));
    const daemon = await startSshd(dir);
    try {
        // Bound to loopback: no other local address reaches it.
        const external = Object.values(os.networkInterfaces()).flat().find(address => address && address.family === 'IPv4' && !address.internal);
        assert.ok(external, 'the private namespace has a non-loopback negative-control address');
        await assert.rejects(new Promise((resolve, reject) => {
            const socket = net.connect(SPRITES_MCP_SSHD_PORT, external.address, () => { socket.destroy(); resolve(undefined); });
            socket.once('error', reject);
        }), /ECONNREFUSED/);
        // Another key, a password or keyboard-interactive login are all refused.
        await assert.rejects(connect(generateSpritesMcpKeyPair().private), /authentication methods failed|Too many authentication failures/);
        await assert.rejects(connect(undefined as never, { password: 'x', tryKeyboard: true }), /authentication methods failed|Too many authentication failures/);
        const client = await connect(key.private);
        try {
            const forwardIn = (address: string, port: number) => new Promise<void>((resolve, reject) => client.forwardIn(address, port, error => error ? reject(error) : resolve()));
            await assert.rejects(forwardIn('0.0.0.0', SPRITES_MCP_FORWARD_PORT), 'no listener on other addresses');
            await assert.rejects(forwardIn('127.0.0.1', SPRITES_MCP_FORWARD_PORT + 1), 'no listener on other ports');
            await assert.rejects(new Promise<void>((resolve, reject) => client.forwardOut('127.0.0.1', 0, '127.0.0.1', apiPort, error => error ? reject(error) : resolve())),
                'no local (-L) forwarding into the Sprite');
            await assert.rejects(new Promise<void>((resolve, reject) => client.exec('id', (error, stream) => {
                if (error) return reject(error);
                stream.once('close', (code: number | null) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
            })), 'no sessions or commands');
            await forwardIn('127.0.0.1', SPRITES_MCP_FORWARD_PORT);
        } finally { client.end(); }
    } finally { await stopSshd(daemon); }
});

if (scenario === 'forward') test('real sshd: the forward carries streamed MCP responses through the proxy, reconnects and tears down', async () => {
    const dir = runDir('forward');
    const sprite = new FakeSprite('real-sshd');
    let daemon: ChildProcess | undefined;
    let proxied = 0;
    let resets = 0;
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
            // The real helper's reset: end the per-connection children of this sshd, keep the daemon.
            if (daemon?.pid) fs.writeFileSync(path.join(dir, 'sshd.pid'), `${daemon.pid}\n`);
            const reset = spawn('bash', ['-c', 'source scripts/sprites-mcp-forward.sh; run_dir="$1"; reset_sessions', 'reset', dir], { stdio: 'ignore' });
            const code = await new Promise<number | null>(resolve => reset.once('exit', resolve));
            assert.equal(code, 0, 'reset-sessions frees the forward listener');
            resets++;
        } else if (daemon) await stopSshd(daemon);
        return { exitCode: 0, stdout: '', stderr: '' };
    };
    // Like the Sprites API proxy: a local listener whose connections reach 127.0.0.1:<sshd port> in the Sprite.
    const sockets = new Set<net.Socket>();
    const pairs: Array<{ socket: net.Socket; upstream: net.Socket }> = [];
    Object.assign(sprite, {
        proxyPort: async (_local: number, remote: number, remoteHost: string) => {
            proxied++;
            const server = net.createServer(socket => {
                const upstream = net.connect(remote, remoteHost);
                sockets.add(socket).add(upstream);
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
        http.get({ host: '127.0.0.1', port: SPRITES_MCP_FORWARD_PORT, path: '/api/mcp', headers: { Authorization: 'Bearer grant' } }, res => {
            let body = '';
            res.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => resolve(body));
        }).on('error', reject);
    });
    const forward = await SpritesMcpForward.start({
        sprite: sprite as never, user: me, signal: AbortSignal.timeout(30_000), onLost: () => assert.fail('lost'), retryDelayMs: 50,
        target: { protocol: 'http:', host: '127.0.0.1', port: apiPort, url: `http://127.0.0.1:${SPRITES_MCP_FORWARD_PORT}/api/mcp` },
    });
    try {
        assert.equal(await call(), 'data: GET /api/mcp Bearer grant\n\ndata: done\n\n');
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
            socket.unpipe(upstream);
            upstream.unpipe(socket);
            socket.destroy();
        }
        const droppedAt = Date.now();
        for (let attempt = 0; forward.connections < 3 && attempt < 400; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(forward.connections, 3, 'the reconnect succeeds once the held port is released');
        assert.ok(Date.now() - droppedAt < 8_000, `reconnected before sshd's dead-peer timeout (${Date.now() - droppedAt} ms)`);
        assert.ok(resets >= 2);
        assert.equal(await call(), 'data: GET /api/mcp Bearer grant\n\ndata: done\n\n');
    } finally { await forward.close(); }
    // close() does not wait for the remote stop; it runs in the background.
    await forward.remoteStop;
    assert.equal(daemon?.exitCode !== null || daemon?.signalCode !== null, true, 'the run sshd is stopped');
    // The per-connection sshd child closes the listener as the connection ends.
    let refused = '';
    for (let attempt = 0; attempt < 100 && !refused.includes('ECONNREFUSED'); attempt++) {
        refused = await call().then(() => '', (error: Error) => error.message);
        if (!refused.includes('ECONNREFUSED')) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.match(refused, /ECONNREFUSED/);
});
