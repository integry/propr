/** Fixed trusted volume importer executable. Refuses host execution and
 * arbitrary argv/environment/mount. Does not unpack or invoke package code. */
import { existsSync } from 'node:fs';
import { readFile, stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import { importNativeSeedStream, NATIVE_SEED_IMPORT_PROTOCOL, NATIVE_SEED_IMPORT_TARGET } from '../packages/core/src/agents/runtime/publicPnpmNativeImporter.js';
import { requireNative } from '../packages/core/src/agents/runtime/publicPnpmNativeFraming.js';
const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C.UTF-8' };
async function requireSandbox(): Promise<void> {
    requireNative(process.argv.length === 3 && process.argv[2] === `--protocol=${NATIVE_SEED_IMPORT_PROTOCOL}` && process.execPath === '/usr/local/bin/node'
        && process.geteuid?.() === 0 && process.getegid?.() === 0);
    requireNative(Object.keys(process.env).length === Object.keys(env).length && Object.entries(env).every(([key, value]) => process.env[key] === value));
    requireNative(Object.values(os.networkInterfaces()).flat().every(address => address && address.internal)
        && !existsSync('/var/run/docker.sock') && !existsSync('/run/docker.sock'));
    const proc = await readFile('/proc/self/status', 'utf8');
    requireNative(/^CapEff:\s+0+$/m.test(proc) && /^NoNewPrivs:\s+1$/m.test(proc));
    const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n').map(line => line.split(' '));
    requireNative(mounts.some(fields => fields[4] === '/' && fields[5].split(',').includes('ro')));
    const target = mounts.find(fields => fields[4] === NATIVE_SEED_IMPORT_TARGET);
    requireNative(target && target[5].split(',').includes('rw'));
    const info = await stat(NATIVE_SEED_IMPORT_TARGET);
    requireNative(info.uid === 0 && info.gid === 0 && info.isDirectory() && !(info.mode & 0o022));
    const temp = mounts.find(fields => fields[4] === '/tmp');
    requireNative(temp && temp[temp.indexOf('-') + 1] === 'tmpfs' && ['rw', 'nodev', 'nosuid', 'noexec'].every(flag => temp[5].split(',').includes(flag)));
    const size = await statfs('/tmp'); requireNative(size.blocks * size.bsize <= 8 * 1024 * 1024);
    // The launcher must still inspect actual exact Docker volume ownership,
    // mount shape, absence of other mounts and memory/PID/CPU configuration.
}
const controller = new AbortController();
for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => controller.abort());
const timer = setTimeout(() => { process.stderr.write('Native seed import deadline exceeded\n'); process.exit(1); }, 175_000);
void (async () => {
    await requireSandbox(); process.umask(0o077);
    const receipt = await importNativeSeedStream(process.stdin, NATIVE_SEED_IMPORT_TARGET, controller.signal);
    controller.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => process.stdout.write(JSON.stringify(receipt) + '\n', error => error ? reject(error) : resolve()));
})().then(() => { clearTimeout(timer); }, () => {
    clearTimeout(timer); process.stdin.destroy(); process.stderr.write('Native seed import refused\n'); process.exitCode = 1;
});
