/** Dedicated helper entrypoint, bundled with the reviewed local validators.
 * Do not run on the host: sandbox guard and fixed protocol intentionally
 * refuse arbitrary execution, environment, paths, commands or input modes. */
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, statfs, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readPublicPnpmNativeInput, requireNative, type NativeReplayInput } from '../packages/core/src/agents/runtime/publicPnpmNativeInput.js';
import { emitPublicPnpmNativeStore, inspectPublicPnpmNativeStore } from '../packages/core/src/agents/runtime/publicPnpmNativeStore.js';
import { makePublicPnpmReplayBlueprint, PNPM_REPLAY_PROTOCOL, PNPM_NATIVE_TOOL_VERSION } from '../packages/core/src/agents/runtime/publicPnpmSeedReplay.js';

const ROOT = '/scratch';
const STORE = '/scratch/store';
const TOOL = '/opt/propr/pnpm-replay/pnpm/bin/pnpm.cjs';
const NODE = '/usr/local/bin/node';
const LOOPBACK = 'http://127.0.0.1:17381';
const OFFICIAL = 'https://registry.npmjs.org';
const MAX_LOG_BYTES = 64 * 1024;
const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/scratch/home', USER: 'node', LOGNAME: 'node', LANG: 'C.UTF-8', CI: 'true',
    COREPACK_ENABLE_NETWORK: '0', NPM_CONFIG_USERCONFIG: '/dev/null', NPM_CONFIG_GLOBALCONFIG: '/dev/null',
    npm_config_ignore_scripts: 'true', npm_config_manage_package_manager_versions: 'false', npm_config_update_notifier: 'false',
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_verify_store_integrity: 'true', npm_config_fetch_retries: '0',
    npm_config_fetch_timeout: '10000', npm_config_registry: LOOPBACK,
};

async function requireSandbox(): Promise<void> {
    requireNative(process.argv.length === 3 && process.argv[2] === `--protocol=${PNPM_REPLAY_PROTOCOL}` && process.execPath === NODE
        && process.geteuid?.() === 1000 && process.getegid?.() === 1000);
    requireNative(Object.keys(process.env).length === Object.keys(env).length && Object.entries(env).every(([key, value]) => process.env[key] === value));
    requireNative(Object.values(os.networkInterfaces()).flat().every(address => address && address.internal)
        && !existsSync('/var/run/docker.sock') && !existsSync('/run/docker.sock'));
    const proc = await readFile('/proc/self/status', 'utf8');
    requireNative(/^CapEff:\s+0+$/m.test(proc) && /^NoNewPrivs:\s+1$/m.test(proc));
    const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n').map(line => line.split(' '));
    requireNative(mounts.some(fields => fields[4] === '/' && fields[5].split(',').includes('ro')));
    for (const [location, maxBytes, maxInodes] of [[ROOT, 1024 * 1024 * 1024, 150_000], ['/tmp', 16 * 1024 * 1024, Infinity]] as const) {
        const mount = mounts.find(fields => fields[4] === location);
        requireNative(mount && mount[mount.indexOf('-') + 1] === 'tmpfs' && ['rw', 'nodev', 'nosuid', 'noexec'].every(flag => mount[5].split(',').includes(flag)));
        const size = await statfs(location);
        requireNative(size.blocks * size.bsize <= maxBytes && size.files <= maxInodes);
    }
    const scratch = await stat(ROOT);
    requireNative(scratch.uid === 1000 && scratch.gid === 1000 && (scratch.mode & 0o777) === 0o700 && (await readdir(ROOT)).length === 0);
}

function runPnpm(cwd: string, args: readonly string[], registry: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        let output = '', size = 0, failed = false;
        const child = spawn(NODE, [TOOL, ...args], { cwd, env: { ...env, npm_config_registry: registry,
            XDG_CACHE_HOME: '/scratch/cache', PNPM_HOME: '/scratch/pnpm-home', npm_config_package_import_method: 'copy',
            npm_config_ignore_pnpmfile: 'true', npm_config_color: 'false', npm_config_child_concurrency: '1', npm_config_network_concurrency: '8',
        }, stdio: ['ignore', 'pipe', 'pipe'] });
        const abort = () => { failed = true; child.kill('SIGKILL'); };
        const collect = (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_LOG_BYTES) { abort(); return; }
            output += chunk.toString('utf8');
        };
        child.stdout.on('data', collect); child.stderr.on('data', collect);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        const timer = setTimeout(abort, 60_000);
        const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
        child.once('error', () => { cleanup(); reject(new Error('Native package manager failed')); });
        child.once('close', (code) => {
            cleanup();
            if (failed || signal.aborted || code !== 0) reject(new Error('Native package manager failed'));
            else resolve(output);
        });
    });
}

async function createWorkspace(input: NativeReplayInput, name: 'warming' | 'offline', loopback: boolean): Promise<string> {
    const directory = path.join(ROOT, name);
    const blueprint = makePublicPnpmReplayBlueprint(input.plan, loopback);
    await mkdir(directory, { mode: 0o700 });
    await writeFile(path.join(directory, 'package.json'), blueprint.manifestJson, { flag: 'wx', mode: 0o600 });
    await writeFile(path.join(directory, 'pnpm-lock.yaml'), blueprint.lockYaml, { flag: 'wx', mode: 0o600 });
    return directory;
}

/** Fixed internal listener serves only the exact verified tarball frames. No
 * metadata lookup, URL rewriting, proxy, redirects, authorization or upstream.
 * Any extra, repeated or unexpected request invalidates native replay. */
async function warmNativeStore(input: NativeReplayInput, workspace: string, signal: AbortSignal): Promise<void> {
    const allowed = new Map(input.packages.map(entry => [entry.pathname, entry]));
    const seen = new Set<string>();
    let failed = false;
    const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 10_000 }, (request, response) => {
        const pathname = request.url ?? '';
        const entry = allowed.get(pathname);
        if (signal.aborted || request.method !== 'GET' || request.headers.host !== '127.0.0.1:17381' || !entry || seen.has(pathname)
            || request.headers.authorization !== undefined || request.headers.range !== undefined || request.headers['content-length'] !== undefined) {
            failed = true; response.writeHead(400); response.end(); return;
        }
        seen.add(pathname);
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': entry.bytes, 'Cache-Control': 'no-store' });
        const source = createReadStream(entry.filename, { highWaterMark: 64 * 1024 });
        source.once('error', () => { failed = true; response.destroy(); });
        response.once('close', () => { if (!response.writableFinished) failed = true; source.destroy(); });
        source.pipe(response);
    });
    server.maxConnections = 16;
    server.keepAliveTimeout = 1000;
    try {
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(17381, '127.0.0.1', resolve); });
        signal.throwIfAborted();
        await runPnpm(workspace, ['fetch', '--ignore-scripts', '--store-dir', STORE, '--reporter=append-only'], LOOPBACK, signal);
        requireNative(!failed && seen.size === allowed.size);
    } finally {
        server.closeAllConnections();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

async function main(signal: AbortSignal): Promise<void> {
    await requireSandbox();
    process.umask(0o077);
    let phase = 'input';
    try {
        const input = await readPublicPnpmNativeInput(process.stdin, ROOT, signal);
        await mkdir(env.HOME, { mode: 0o700 });
        // No repo command, workspace, user config or ambient package-manager binary.
        phase = 'tool';
        requireNative((await runPnpm(ROOT, ['--version'], LOOPBACK, signal)).trim() === PNPM_NATIVE_TOOL_VERSION);
        phase = 'warm';
        const warming = await createWorkspace(input, 'warming', true);
        await warmNativeStore(input, warming, signal);
        // Fresh ordinary integrity-only official lock, no listener, and explicitly
        // offline. Verify exact graph is reusable before releasing any bytes.
        phase = 'offline';
        const offline = await createWorkspace(input, 'offline', false);
        const result = await runPnpm(offline, ['install', '--offline', '--frozen-lockfile', '--ignore-scripts', '--store-dir', STORE, '--reporter=append-only'], OFFICIAL, signal);
        requireNative(new RegExp(`reused ${input.plan.packages.length}, downloaded 0(?:,|\\b)`).test(result));
        await rm(warming, { recursive: true, force: true });
        await rm(offline, { recursive: true, force: true });
        await rm(path.join(ROOT, 'tarballs'), { recursive: true, force: true });
        phase = 'store';
        const receipt = await inspectPublicPnpmNativeStore(STORE, input, signal);
        phase = 'output';
        await emitPublicPnpmNativeStore(STORE, receipt, process.stdout, signal);
    } catch { throw new Error(`Native replay refused during ${phase}`); }
}

const controller = new AbortController();
for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => controller.abort());
// Process deadline covers asynchronous input/output stalls; a synchronous
// parser can delay the timer. The admitted launcher must enforce a separate
// hard container timeout,
// exact cleanup and successful exit before trusting any partial stdout.
const timer = setTimeout(() => { process.stderr.write('Native replay deadline exceeded\n'); process.exit(1); }, 175_000);
void main(controller.signal).then(() => { clearTimeout(timer); }, error => {
    clearTimeout(timer);
    process.stdin.destroy();
    // Fixed phase names only, never raw native logs, package data or paths.
    process.stderr.write(`${error instanceof Error && /^Native replay refused during (input|tool|warm|offline|store|output)$/.test(error.message) ? error.message : 'Native replay sandbox refused'}\n`);
    process.exitCode = 1;
});
