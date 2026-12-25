import { open, readlink } from 'node:fs/promises';

export interface WorkerKernelEvidence { cgroup: string; mountinfo: string; mountNamespace: string }

/** Procfs is the worker's own kernel view, not a configurable/container-name claim. */
async function boundedProc(file: string, limit: number): Promise<string> {
    const handle = await open(file, 'r');
    try {
        const bytes = Buffer.alloc(limit + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
            if (!bytesRead) return bytes.subarray(0, offset).toString('utf8');
            offset += bytesRead;
        }
        throw new Error('Worker kernel inventory exceeds its evidence bound');
    } finally { await handle.close(); }
}

export async function readWorkerKernelEvidence(): Promise<WorkerKernelEvidence | null> {
    if (process.platform !== 'linux') return null;
    try {
        const [cgroup, mountinfo, mountNamespace] = await Promise.all([
            boundedProc('/proc/self/cgroup', 64 * 1024), boundedProc('/proc/self/mountinfo', 1024 * 1024), readlink('/proc/self/ns/mnt'),
        ]);
        return { cgroup, mountinfo, mountNamespace };
    } catch { return null; }
}
