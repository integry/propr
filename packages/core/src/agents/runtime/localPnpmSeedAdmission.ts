/** Actual local-only, credential-free binary preflight launch. Uses the same
 * physical Docker create/register/start admission as providers, not the text
 * logging/streaming agent executor. No caller-supplied executable, mount, argv,
 * environment or bypass of admission. Not enabled by any request/config yet. */
import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { prepareAdmittedAgent } from '../agentRunAdmissionContainer.js';
import { checkAdmissionAbort, type AdmissionConfig, type AdmissionDocker, type AdmissionRedis, type AdmissionRunnerRef } from '../agentRunAdmission.js';
import { currentAgentAdmissionNesting } from '../agentRunNesting.js';
import { privatePublicPnpmArtifactDirectory, PUBLIC_PNPM_SEED_FILENAME } from './publicPnpmSeedArtifact.js';
import { isVerifiedNativeReplayContract, publicPnpmNativeInputHeader, PNPM_REPLAY_HELPER_PATH, PNPM_REPLAY_PROTOCOL, type NetworklessPnpmReplayContract } from './publicPnpmSeedReplay.js';
import { receivePublicPnpmNativeSeed, discardReceivedNativeSeed, type NativeHelperCompletion, type ReceivedNativeSeed } from './publicPnpmNativeReceiver.js';
import { NATIVE_SEED_IMPORTER_PATH, NATIVE_SEED_IMPORT_TARGET } from './publicPnpmNativeImporter.js';
import { isVerifiedNativeImporterLaunch, prepareReceivedNativeSeedVolume, type NativeImporterLaunch, type NativeImporterCompletion, type NativeImporterPin, type InspectedNativeImporter } from './publicPnpmNativeVolumeImport.js';
import { requireNative } from './publicPnpmNativeFraming.js';
import type { RepositoryDependencySeedVolumes } from './repositoryDependencySeedVolumes.js';

const DOCKER = '/usr/bin/docker';
const SOCKET = 'unix:///var/run/docker.sock';
const HEX = /^[a-f0-9]{64}$/;
const exec = promisify(execFile);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const MAX_STDERR = 64 * 1024;
const MAX_EXECUTABLE = 2 * 1024 * 1024;
interface Role {
    kind: 'helper' | 'importer'; image: string; executableDigest: string; executable: string;
    createOptions: readonly string[]; entrypointArgs: readonly string[];
    mount?: readonly ['--mount', string];
}
interface RoleCompletion { image: string; executableDigest: string; daemonDigest: string; containerId: string; exitCode: number; removed: true }
/** Worker infrastructure, not request data. The runner must be the actual
 * single built-in Docker runner, its effective limit included, and caller
 * must be before provider placement/staging of a held admission. */
export interface LocalPnpmSeedAdmissionOptions {
    root: string;
    config: AdmissionConfig;
    directAgentAlias: string;
    runner: AdmissionRunnerRef;
    /** Explicit isolated test ledger or existing worker-owned client. */
    client?: AdmissionRedis;
}

/** Safely stream the one exact authenticated raw file over binary stdin. No
 * bind mount, directory path or secret is passed into the helper. */
async function* replayInput(contract: NetworklessPnpmReplayContract, directory: string, signal: AbortSignal): AsyncGenerator<Buffer> {
    const root = await privatePublicPnpmArtifactDirectory(directory), filename = path.join(root, PUBLIC_PNPM_SEED_FILENAME);
    const expected = contract.prepared.artifact, header = publicPnpmNativeInputHeader(contract.prepared);
    requireNative(header);
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const initial = await handle.stat();
        requireNative(initial.isFile() && initial.uid === process.geteuid?.() && initial.nlink === 1 && (initial.mode & 0o7777) === 0o600 && initial.size === expected.bytes);
        yield header;
        let position = 0;
        const digest = createHash('sha256');
        while (position < expected.bytes) {
            signal.throwIfAborted();
            const buffer = Buffer.alloc(Math.min(expected.bytes - position, 64 * 1024));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            requireNative(bytesRead > 0);
            const data = buffer.subarray(0, bytesRead); digest.update(data); position += bytesRead; yield data;
        }
        const final = await handle.stat(), named = await fs.lstat(filename);
        requireNative(named.isFile() && named.nlink === 1 && named.dev === initial.dev && named.ino === initial.ino
            && named.size === initial.size && named.mtimeMs === initial.mtimeMs && named.ctimeMs === initial.ctimeMs
            && final.size === initial.size && final.mtimeMs === initial.mtimeMs && final.ctimeMs === initial.ctimeMs && digest.digest('hex') === expected.digest);
    } finally { await handle.close(); }
    signal.throwIfAborted();
}

/** A role's actual Docker inspect must prove its exact readonly image,
 * networkless isolation and intended mount (helper none; importer one owned
 * volume). No credential-bearing run spec is reused. */
interface HostInspect {
    NetworkMode?: unknown; ReadonlyRootfs?: unknown; Privileged?: unknown; CapDrop?: unknown; SecurityOpt?: unknown;
    [key: string]: unknown; PidMode?: unknown; IpcMode?: unknown; LogConfig?: { Type?: unknown }; PortBindings?: Record<string, unknown>;
    Memory?: unknown; MemorySwap?: unknown; NanoCpus?: unknown; PidsLimit?: unknown;
    Mounts?: { Type?: unknown; Source?: unknown; Target?: unknown; ReadOnly?: unknown; VolumeOptions?: { NoCopy?: unknown } }[];
    Tmpfs?: Record<string, string>;
}
interface ContainerInspect { Id?: unknown; Image?: unknown; Config: { User?: unknown; Entrypoint?: unknown; Cmd?: unknown; OpenStdin?: unknown; Tty?: unknown }; HostConfig: HostInspect; Mounts?: { Type?: unknown; Name?: unknown; Destination?: unknown; RW?: unknown; Driver?: unknown }[] }
function vacant(value: unknown): boolean { return value === null || value === undefined || Array.isArray(value) && value.length === 0; }
function validateRoleIdentity(c: ContainerInspect, id: string, role: Role): void {
    const h = c.HostConfig;
    requireNative(c.Id === id && c.Image === role.image && c.Config.User === (role.kind === 'helper' ? '1000:1000' : '0:0')
        && JSON.stringify(c.Config.Entrypoint) === JSON.stringify(['/usr/bin/env']) && JSON.stringify(c.Config.Cmd) === JSON.stringify(role.entrypointArgs)
        && c.Config.OpenStdin === true && !c.Config.Tty && h.NetworkMode === 'none' && h.ReadonlyRootfs === true && !h.Privileged);
    requireNative(JSON.stringify(h.CapDrop) === '["ALL"]' && JSON.stringify(h.SecurityOpt) === '["no-new-privileges"]');
    requireNative(['CapAdd', 'Binds', 'VolumesFrom', 'Devices', 'DeviceRequests'].every(key => vacant(h[key]))
        && Object.keys(h.PortBindings ?? {}).length === 0 && h.PidMode !== 'host' && h.IpcMode !== 'host' && h.LogConfig?.Type === 'none');
}
function validateRoleResources(h: HostInspect, role: Role): void {
    const memory = (role.kind === 'helper' ? 1536 : 256) * 1024 * 1024;
    requireNative(h.Memory === memory && h.MemorySwap === memory && h.NanoCpus === 1_000_000_000 && h.PidsLimit === (role.kind === 'helper' ? 64 : 32));
}
function validateImporterTmpfs(h: HostInspect): void {
    requireNative(Object.keys(h.Tmpfs ?? {}).length === 1 && h.Tmpfs?.['/tmp'] === 'rw,nosuid,nodev,noexec,size=8m,mode=1777');
}
function validateImportMount(c: ContainerInspect, role: Role): void {
    const h = c.HostConfig;
    const source = /^type=volume,source=(propr-dependency-seed-[a-f0-9]{16}-[a-f0-9-]{36}),target=\/opt\/propr\/dependency-cache-builder,volume-nocopy$/.exec(role.mount?.[1] ?? '')?.[1];
    requireNative(source && h.Mounts?.length === 1 && c.Mounts?.length === 1);
    validateImporterTmpfs(h);
    const mount = h.Mounts[0], actual = c.Mounts[0];
    requireNative(mount.Type === 'volume' && mount.Source === source && mount.Target === NATIVE_SEED_IMPORT_TARGET && !mount.ReadOnly && mount.VolumeOptions?.NoCopy === true);
    requireNative(actual.Type === 'volume' && actual.Name === source && actual.Destination === NATIVE_SEED_IMPORT_TARGET && actual.RW === true && actual.Driver === 'local');
}
function validateRoleInspect(value: unknown, id: string, role: Role): void {
    requireNative(Array.isArray(value) && value.length === 1);
    const c = value[0] as ContainerInspect, h = c.HostConfig;
    validateRoleIdentity(c, id, role); validateRoleResources(h, role);
    if (role.kind === 'helper') {
        requireNative(!h.Mounts?.length && Array.isArray(c.Mounts) && c.Mounts.length === 0 && h.Tmpfs?.['/scratch'] === 'rw,nosuid,nodev,noexec,size=1024m,nr_inodes=150000,uid=1000,gid=1000,mode=0700'
            && h.Tmpfs?.['/tmp'] === 'rw,nosuid,nodev,noexec,size=16m,mode=1777' && Object.keys(h.Tmpfs).length === 2);
    } else validateImportMount(c, role);
}

interface RunningRole { stdout: Readable; completion: Promise<RoleCompletion>; cancel: () => void }
export class LocalPnpmSeedAdmission {
    private constructor(private readonly options: LocalPnpmSeedAdmissionOptions, private readonly dockerHome: string, private readonly daemonId: string) {}
    private readonly active = new Set<Promise<unknown>>();
    private starting = false;
    private readonly lifetime = new AbortController();
    private closed = false;
    get daemonDigest(): string { return hash(this.daemonId); }
    static async open(options: LocalPnpmSeedAdmissionOptions): Promise<LocalPnpmSeedAdmission> {
        requireNative(options.runner.id === 'docker' && !!options.directAgentAlias && !currentAgentAdmissionNesting()?.parent && !currentAgentAdmissionNesting()?.register);
        const cli = await fs.stat(DOCKER);
        requireNative(cli.isFile() && cli.uid === 0 && !(cli.mode & 0o022) && (cli.mode & 0o111));
        const root = await privatePublicPnpmArtifactDirectory(options.root), home = await fs.mkdtemp(path.join(root, 'docker-seed-'));
        const instance = new LocalPnpmSeedAdmission({ ...options, root, config: Object.freeze({ ...options.config }), runner: { ...options.runner } }, home, '');
        try {
            const daemon = await instance.docker(['info', '--format', '{{.ID}}']);
            requireNative(daemon && daemon.length <= 256 && !/\s/.test(daemon));
            return new LocalPnpmSeedAdmission(instance.options, home, daemon);
        } catch (error) { await fs.rm(home, { recursive: true, force: true }); throw error; }
    }
    private environment(): NodeJS.ProcessEnv { return { PATH: '/usr/bin:/bin', HOME: this.dockerHome, DOCKER_CONFIG: this.dockerHome }; }
    private async docker(args: readonly string[], timeout = 15_000): Promise<string> {
        try { return (await exec(DOCKER, ['--host', SOCKET, ...args], { env: this.environment(), timeout, maxBuffer: 128 * 1024 })).stdout.trim(); }
        catch { throw new Error('Local dependency seed Docker operation unavailable'); }
    }
    private async assertDaemon(): Promise<void> { requireNative(await this.docker(['info', '--format', '{{.ID}}']) === this.daemonId); }
    private async absent(id: string): Promise<boolean> {
        await this.assertDaemon();
        return !(await this.docker(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`])).split('\n').includes(id);
    }
    private admissionDocker(): AdmissionDocker {
        return {
            daemon: async () => { await this.assertDaemon(); return this.daemonId; },
            assertEmpty: async (instance, runner) => {
                await this.assertDaemon();
                requireNative(!await this.docker(['ps', '-aq', '--filter', `label=propr.agent-admission.instance=${hash(instance)}`, ...(runner ? ['--filter', `label=propr.agent-admission.runner=${runner}`] : [])]));
            },
            create: async args => {
                await this.assertDaemon();
                const id = await this.docker(['create', ...args.slice(1)], 120_000); requireNative(HEX.test(id)); return id;
            },
            remove: async id => {
                requireNative(HEX.test(id));
                if (await this.absent(id)) return;
                try { await this.docker(['rm', '-f', id], 30_000); } catch { /* confirm absence separately */ }
                requireNative(await this.absent(id));
            },
        };
    }
    private async inspectExecutable(id: string, role: Role): Promise<void> {
        const dir = await fs.mkdtemp(path.join(this.dockerHome, 'seed-executable-'));
        try {
            const copy = path.join(dir, 'binary');
            await this.docker(['cp', `${id}:${role.executable}`, copy]);
            const info = await fs.lstat(copy);
            requireNative(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size > 0 && info.size <= MAX_EXECUTABLE);
            requireNative(hash(await fs.readFile(copy)) === role.executableDigest);
        } finally { await fs.rm(dir, { recursive: true, force: true }); }
    }
    private async startRole(role: Role, input: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<RunningRole> {
        requireNative(!this.closed && !this.starting && this.active.size === 0 && HEX.test(role.executableDigest));
        this.starting = true;
        try { return await this.launchRole(role, input, signal); } finally { this.starting = false; }
    }
    private async launchRole(role: Role, input: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<RunningRole> {
        const controller = new AbortController(), timeout = AbortSignal.timeout(180_000), combined = AbortSignal.any([signal, timeout, controller.signal, this.lifetime.signal]);
        await this.assertDaemon();
        requireNative(await this.docker(['image', 'inspect', '--format', '{{.Id}}|{{.Architecture}}', role.image]) === `${role.image}|amd64`);
        // No exemption, no nested/placed hold: acquire a full physical slot on
        // the actual built-in runner, create then register immutable ID, before start.
        const args = ['run', '--log-driver', 'none', ...role.createOptions, ...(role.mount ?? []), role.image, ...role.entrypointArgs];
        const admitted = await prepareAdmittedAgent(args, { config: this.options.config, client: this.options.client, docker: this.admissionDocker(),
            agentAlias: this.options.directAgentAlias, runner: this.options.runner, nesting: {}, signal: combined });
        requireNative(admitted);
        let child: ChildProcessWithoutNullStreams;
        try {
            checkAdmissionAbort(admitted.signal);
            validateRoleInspect(JSON.parse(await this.docker(['inspect', admitted.id])), admitted.id, role);
            await this.inspectExecutable(admitted.id, role);
            await this.assertDaemon(); checkAdmissionAbort(admitted.signal);
            child = spawn(DOCKER, ['--host', SOCKET, 'start', '--attach', '--interactive', admitted.id], { env: this.environment(), stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (error) { await admitted.finish(); throw error; }
        const actualSignal = AbortSignal.any([combined, admitted.signal]);
        const kill = () => { child.kill('SIGKILL'); };
        actualSignal.addEventListener('abort', kill, { once: true }); if (actualSignal.aborted) kill();
        let stderrBytes = 0;
        child.stderr.on('data', (data: Buffer) => { stderrBytes += data.length; if (stderrBytes > MAX_STDERR) controller.abort(); });
        const closed = new Promise<number>((resolve, reject) => {
            child.once('error', reject); child.once('close', code => code === null ? reject(new Error('Native preflight process stopped')) : resolve(code));
        });
        const feed = pipeline(Readable.from(input), child.stdin, { signal: actualSignal });
        const completion = (async (): Promise<RoleCompletion> => {
            let exitCode: number;
            try {
                [exitCode] = await Promise.all([closed, feed]);
                actualSignal.throwIfAborted();
                requireNative(await this.docker(['inspect', '--format', '{{.State.ExitCode}}', admitted.id]) === String(exitCode));
            } catch (error) {
                controller.abort(); await closed.catch(() => undefined); throw error;
            } finally {
                actualSignal.removeEventListener('abort', kill);
                // The normal ledger's finish removes exact container and only
                // then releases physical capacity. No second uncharged launch.
                await admitted.finish();
                requireNative(await this.absent(admitted.id));
            }
            return Object.freeze({ image: role.image, executableDigest: role.executableDigest, daemonDigest: this.daemonDigest, containerId: admitted.id, exitCode, removed: true });
        })();
        this.active.add(completion);
        void completion.then(() => this.active.delete(completion), () => this.active.delete(completion));
        return { stdout: child.stdout, completion, cancel: () => controller.abort() };
    }
    async replay(contract: NetworklessPnpmReplayContract, dirs: { raw: string; scratch: string }, signal: AbortSignal): Promise<ReceivedNativeSeed | null> {
        requireNative(isVerifiedNativeReplayContract(contract));
        const running = await this.startRole({ kind: 'helper', image: contract.image, executableDigest: contract.helperExecutableDigest, executable: PNPM_REPLAY_HELPER_PATH,
            createOptions: contract.fixedCreateOptions, entrypointArgs: contract.fixedEntrypointArgs }, replayInput(contract, dirs.raw, signal), signal);
        const completion: Promise<NativeHelperCompletion> = running.completion.then(result => ({ ...result, protocol: PNPM_REPLAY_PROTOCOL }));
        let received: ReceivedNativeSeed | null = null;
        try {
            received = await receivePublicPnpmNativeSeed(contract, dirs, { output: running.stdout, completion }, { signal });
            if (!received) running.cancel();
            await completion;
            return received;
        } catch (error) { if (received) await discardReceivedNativeSeed(received); throw error; }
        finally { if (!received) { running.cancel(); await completion.catch(() => undefined); } }
    }
    async import(launch: NativeImporterLaunch, input: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<NativeImporterCompletion> {
        requireNative(isVerifiedNativeImporterLaunch(launch) && launch.daemonDigest === this.daemonDigest);
        const running = await this.startRole({ kind: 'importer', image: launch.image, executableDigest: launch.executableDigest, executable: NATIVE_SEED_IMPORTER_PATH,
            createOptions: launch.createOptions, entrypointArgs: launch.entrypointArgs, mount: launch.mount }, input, signal);
        const chunks: Buffer[] = []; let size = 0;
        try {
            for await (const chunk of running.stdout) { size += chunk.length; requireNative(size <= 512); chunks.push(Buffer.from(chunk)); }
            return { ...await running.completion, stdout: Buffer.concat(chunks, size) };
        } catch (error) { running.cancel(); await running.completion.catch(() => undefined); throw error; }
    }
    async close(): Promise<void> {
        this.closed = true;
        this.lifetime.abort();
        while (this.starting) await new Promise(resolve => setTimeout(resolve, 10));
        await Promise.allSettled([...this.active]);
        await fs.rm(this.dockerHome, { recursive: true, force: true });
    }
}

/** Real sequential pre-provider admission: helper slot released, independently
 * received bundle imported under another actual slot, then provider may admit.
 * Call only after separately verified public source, repo-admin opt-in and
 * runtime/credential scope; absent production pin/gate means no user caller. */
export async function buildAdmittedLocalPnpmSeed(session: LocalPnpmSeedAdmission, volumes: RepositoryDependencySeedVolumes,
    { contract, dirs, importer }: { contract: NetworklessPnpmReplayContract; dirs: { raw: string; scratch: string }; importer: { expected: NativeImporterPin; observed: InspectedNativeImporter } }, signal: AbortSignal): Promise<boolean> {
    let received: ReceivedNativeSeed | null = null;
    try {
        received = await session.replay(contract, dirs, signal);
        if (!received) return false;
        return await prepareReceivedNativeSeedVolume(volumes, received, { ...importer, run: (launch, input, activeSignal) => session.import(launch, input, activeSignal) }, signal);
    } catch { return false; }
    finally { if (received) await discardReceivedNativeSeed(received); await session.close(); }
}
