/** Parsers for container resource samples, shared by the instance's Docker sampler and the `propr runner` process. */

/** One observation of a running sandbox. Cumulative CPU is exact; a CPU percentage is integrated. */
export interface ComputeUsageSample {
    atMs: number;
    /** Cumulative CPU time of the sandbox so far (cgroup `cpu.stat` `usage_usec`). */
    cpuSeconds?: number;
    /** Instantaneous CPU use in percent of one core (`docker stats`), when no cumulative figure is available. */
    cpuPercent?: number;
    memoryBytes?: number;
    /** Highest memory the kernel recorded so far (cgroup `memory.peak`). */
    memoryPeakBytes?: number;
}

/**
 * Run inside a container (`docker exec ... sh -c`), reads the container's own cgroup v2 accounting: cumulative CPU (`cpu.stat`),
 * current and peak memory. Labelled so a missing file (no `memory.peak` before
 * Linux 5.19) cannot shift the other figures.
 */
export const CONTAINER_CGROUP_REPORT_SCRIPT = 'cd /sys/fs/cgroup 2>/dev/null || exit 3; '
    + 'for f in memory.current memory.peak; do [ -r "$f" ] && printf "%s %s\\n" "$f" "$(cat "$f")"; done; '
    + 'cat cpu.stat 2>/dev/null; exit 0';

/**
 * Parses the cgroup v2 report the sampler prints inside the sandbox: lines
 * `memory.current <bytes>`, `memory.peak <bytes>` and the `cpu.stat` lines
 * (`usage_usec <microseconds>`). Missing files leave their figure out.
 */
export function parseCgroupReport(output: string, atMs: number): ComputeUsageSample | null {
    const sample: ComputeUsageSample = { atMs };
    for (const line of output.split('\n')) {
        const [key, value] = line.trim().split(/\s+/);
        const number = Number(value);
        if (!key || value === undefined || !Number.isFinite(number) || number < 0) continue;
        if (key === 'memory.current') sample.memoryBytes = number;
        else if (key === 'memory.peak') sample.memoryPeakBytes = number;
        else if (key === 'usage_usec') sample.cpuSeconds = number / 1e6;
    }
    return sample.memoryBytes !== undefined || sample.cpuSeconds !== undefined ? sample : null;
}

const SIZE_UNITS: Record<string, number> = {
    b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
};

/** `512.3MiB` → bytes; null when unparseable. */
export function parseDockerSize(value: string): number | null {
    const match = /^([\d.]+)(?:\s*([a-z]+))?$/i.exec(value.trim());
    if (!match) return null;
    const factor = SIZE_UNITS[(match[2] ?? 'b').toLowerCase()];
    const amount = Number(match[1]);
    return factor === undefined || !Number.isFinite(amount) ? null : amount * factor;
}

/** Parses `docker stats --format '{{.CPUPerc}}\t{{.MemUsage}}'` output (`12.34%\t512.3MiB / 2GiB`). */
export function parseDockerStatsLine(output: string, atMs: number): ComputeUsageSample | null {
    const [cpu, memory] = output.trim().split('\t');
    if (cpu === undefined || memory === undefined) return null;
    const cpuPercent = Number(cpu.replace('%', '').trim());
    const memoryBytes = parseDockerSize(memory.split('/')[0] ?? '');
    const sample: ComputeUsageSample = { atMs };
    if (Number.isFinite(cpuPercent) && cpuPercent >= 0) sample.cpuPercent = cpuPercent;
    if (memoryBytes !== null) sample.memoryBytes = memoryBytes;
    return sample.cpuPercent !== undefined || sample.memoryBytes !== undefined ? sample : null;
}
