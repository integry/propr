import { readFile, readlink } from 'node:fs/promises';

export interface DispatchProcessIdentity {
    bootId: string;
    pidNamespace: string;
    pid: number;
    start: string;
}
interface ProcRecord {
    pid: number;
    state: string;
    start: string;
}
interface ProcessProbe {
    scope(): Promise<DispatchProcessIdentity | null>;
    stat(pid: number): Promise<ProcRecord | 'absent' | null>;
}

function parseStat(contents: string): ProcRecord | null {
    // comm can contain spaces/parentheses; starttime is field 22.
    const fields = contents.slice(contents.lastIndexOf(')') + 2).trim().split(/\s+/);
    const pid = Number(contents.slice(0, contents.indexOf(' ')));
    return Number.isSafeInteger(pid) && pid > 0 && /^[A-Z]$/.test(fields[0] ?? '') && /^\d+$/.test(fields[19] ?? '')
        ? { pid, state: fields[0], start: fields[19] } : null;
}

let cachedIdentity: Promise<DispatchProcessIdentity | null> | undefined;
export function currentDispatchProcessIdentity(): Promise<DispatchProcessIdentity | null> {
    cachedIdentity ??= (async () => {
        if (process.platform !== 'linux') return null;
        try {
            const [bootId, pidNamespace, stat, procSelf, status] = await Promise.all([
                readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readlink('/proc/self/ns/pid'),
                readFile('/proc/self/stat', 'utf8'), readlink('/proc/self'), readFile('/proc/self/status', 'utf8'),
            ]);
            const current = parseStat(stat);
            // A host /proc bind mount or sufficiently restricted procfs is
            // not our PID namespace and cannot establish absence there.
            const nsPids = /^NSpid:\s*(.+)$/m.exec(status)?.[1]?.trim().split(/\s+/);
            if (current?.pid !== process.pid || procSelf !== String(process.pid) || nsPids?.length !== 1 || nsPids[0] !== procSelf) return null;
            return { bootId: bootId.trim(), pidNamespace, pid: current.pid, start: current.start };
        } catch { return null; }
    })();
    return cachedIdentity;
}

const processProbe: ProcessProbe = {
    scope: currentDispatchProcessIdentity,
    async stat(pid) {
        try {
            const record = parseStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
            return record?.pid === pid ? record : null;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
            // hidepid can also return ENOENT. Check that the proc mount is
            // not filtering other workers before using process absence.
            try {
                const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n');
                const proc = mounts.filter(line => line.split(' ')[4] === '/proc');
                return proc.length && proc.every(line => / - proc /.test(line) && !/\bhidepid=(?!0\b|off\b)/.test(line))
                    ? 'absent' : null;
            } catch { return null; }
        }
    },
};

export function parseDispatchProcessIdentity(value: string | null): DispatchProcessIdentity | null {
    if (!value) return null;
    try {
        const owner = JSON.parse(value) as DispatchProcessIdentity;
        return owner && /^[\da-f-]{36}$/i.test(owner.bootId) && /^pid:\[\d+\]$/.test(owner.pidNamespace)
            && Number.isSafeInteger(owner.pid) && owner.pid > 0 && /^\d+$/.test(owner.start) ? owner : null;
    } catch { return null; }
}

/** Only an exact process identity observed in an equivalent procfs scope can
 * prove death. A different boot, namespace, permission error or invalid
 * proc response is unknown, never an invitation to run the issue again. */
export async function issueDispatchProcessStatus(
    owner: DispatchProcessIdentity | null, probe: ProcessProbe = processProbe,
): Promise<'stopped' | 'alive' | 'unknown'> {
    if (!owner) return 'unknown';
    const current = await probe.scope();
    if (!current || owner.bootId !== current.bootId || owner.pidNamespace !== current.pidNamespace) return 'unknown';
    if (owner.pid === current.pid && owner.start === current.start) return 'alive';
    const stat = await probe.stat(owner.pid);
    if (!stat || (stat !== 'absent' && stat.pid !== owner.pid)) return 'unknown';
    if (stat === 'absent' || stat.start !== owner.start || ['Z', 'X'].includes(stat.state)) return 'stopped';
    return 'alive';
}
