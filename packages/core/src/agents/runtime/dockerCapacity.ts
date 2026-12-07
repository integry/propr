import { execFile } from 'node:child_process';
import { dockerMemoryLimitBytes, resolveAgentContainerResources } from '../agentContainerResources.js';
import logger from '../../utils/logger.js';
import type { AgentRuntimeCapacity } from './types.js';

/** What `docker info` reports of the daemon's resources. On Docker Desktop these are its Linux VM's, not the host's. */
export interface DockerDaemonResources {
    cpus: number;
    memoryBytes: number;
}

export type DockerInfoReader = (environment: NodeJS.ProcessEnv) => Promise<DockerDaemonResources>;

/** `docker info --format '{{json .}}'`: `NCPU` and `MemTotal` of the daemon the worker launches on. */
export const readDockerInfo: DockerInfoReader = environment => new Promise((resolve, reject) => {
    execFile('docker', ['info', '--format', '{{json .}}'], { env: environment, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        if (error) { reject(error); return; }
        try {
            const info = JSON.parse(stdout) as { NCPU?: unknown; MemTotal?: unknown };
            const cpus = Number(info.NCPU);
            const memoryBytes = Number(info.MemTotal);
            if (!(cpus > 0) || !(memoryBytes > 0)) throw new Error('docker info reported no CPUs or memory');
            resolve({ cpus, memoryBytes });
        } catch (parseError) { reject(parseError); }
    });
});

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, '')} GiB`;

/**
 * The runs a Docker daemon can hold: its CPUs divided by the per-run CPU limit
 * (`AGENT_CONTAINER_CPU_LIMIT`) and its memory divided by the per-run memory
 * limit (`AGENT_CONTAINER_MEMORY_LIMIT`), whichever is lower, and at least one.
 *
 * The per-run limits are resolved exactly as a container launch resolves them:
 * without `AGENT_CONTAINER_CPU_LIMIT` the default CPU quota comes from the
 * worker's own CPUs (`availableParallelism()`), not the daemon's, so the
 * divisor is the quota the launched containers actually get.
 * `workerCpus` overrides that detection for tests only.
 */
export function dockerCapacityFromResources(
    resources: DockerDaemonResources,
    environment: NodeJS.ProcessEnv,
    workerCpus?: number,
): AgentRuntimeCapacity {
    const perRun = resolveAgentContainerResources(environment, workerCpus);
    const cpusPerRun = Number(perRun.cpus);
    const memoryPerRun = dockerMemoryLimitBytes(perRun.memory);
    // A small epsilon so 8 / 0.1 is 80, not 79.
    const byCpu = Math.floor(resources.cpus / cpusPerRun + 1e-9);
    const byMemory = Math.floor(resources.memoryBytes / memoryPerRun + 1e-9);
    return {
        limit: Math.max(1, Math.min(byCpu, byMemory)),
        source: `docker info: ${resources.cpus} CPUs / ${perRun.cpus} per run (AGENT_CONTAINER_CPU_LIMIT) = ${byCpu}, `
            + `${gib(resources.memoryBytes)} / ${perRun.memory} per run (AGENT_CONTAINER_MEMORY_LIMIT) = ${byMemory}`,
    };
}

/**
 * Reads `docker info` once, caches it and refreshes it on a timer (which does
 * not hold the worker open). A failed refresh keeps the last reading; with no
 * reading at all the runner infers no limit.
 */
export class DockerCapacityProbe {
    private reading?: Promise<DockerDaemonResources | Error>;
    private timer?: NodeJS.Timeout;

    constructor(
        private readonly environment: NodeJS.ProcessEnv = process.env,
        private readonly read: DockerInfoReader = readDockerInfo,
        private readonly refreshMs = 5 * 60_000,
    ) {}

    private refresh(previous?: DockerDaemonResources): Promise<DockerDaemonResources | Error> {
        return this.read(this.environment).catch((error: unknown) => {
            logger.warn({ error: String(error) }, 'docker info failed; the Docker runner limit keeps its last reading');
            return previous ?? (error instanceof Error ? error : new Error(String(error)));
        });
    }

    async capacity(): Promise<AgentRuntimeCapacity> {
        if (!this.reading) {
            this.reading = this.refresh();
            this.timer = setInterval(() => {
                const current = this.reading;
                void current?.then(last => {
                    const next = this.refresh(last instanceof Error ? undefined : last);
                    // Swap in only once read, so callers never wait on a refresh.
                    void next.then(() => { if (this.reading === current) this.reading = next; });
                });
            }, this.refreshMs);
            this.timer.unref();
        }
        const resources = await this.reading;
        if (resources instanceof Error) return { limit: null, source: `docker info unavailable: ${resources.message}` };
        return dockerCapacityFromResources(resources, this.environment);
    }

    close(): void {
        clearInterval(this.timer);
        this.timer = undefined;
        this.reading = undefined;
    }
}
