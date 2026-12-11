/**
 * The Docker runner's admission hooks: daemon identity, emptiness of the
 * instance's (and runner's) labelled containers, and confirmed `rm -f`.
 * Kept apart from the admission core so runtimes can import it without
 * loading the ledger.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AdmissionDocker, AdmissionRunnerHooks } from './agentRunAdmission.js';

const exec = promisify(execFile);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export function admissionDocker(env: NodeJS.ProcessEnv, cwd?: string): AdmissionDocker {
    const execute = (args: string[], timeout: number) => exec('docker', args, { env, cwd, timeout, maxBuffer: 1024 * 1024 });
    return {
        async daemon() {
            const { stdout } = await execute(['info', '--format', '{{.ID}}'], 10_000);
            if (!stdout.trim()) throw new Error('Docker daemon identity unavailable');
            return stdout.trim();
        },
        async assertEmpty(instance, runner) {
            const filters = ['--filter', `label=propr.agent-admission.instance=${sha256(instance)}`, ...(runner ? ['--filter', `label=propr.agent-admission.runner=${runner}`] : [])];
            const { stdout } = await execute(['ps', '-aq', ...filters], 10_000);
            if (stdout.trim()) throw new Error('Agent admission state missing while Docker containers survive; drain before recovery');
        },
        async create(args) {
            // execFile errors embed the full command, which can contain credentials.
            // Never propagate that error or its cause outside this boundary.
            const { stdout } = await execute(['create', ...args.slice(1)], 120_000).catch(() => { throw new Error('Docker could not create the admitted agent container; inspect the Docker daemon for details'); });
            const id = stdout.trim();
            if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker create returned no immutable container ID');
            return id;
        },
        async remove(id) {
            if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid admission container ID');
            // A successful daemon query, not an ambiguous CLI error, proves absence.
            const { stdout } = await execute(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`], 10_000);
            if (!stdout.split('\n').includes(id)) return;
            try { await execute(['rm', '-f', id], 30_000); }
            catch (error) {
                const check = await execute(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`], 10_000);
                if (check.stdout.split('\n').includes(id)) throw error;
            }
        },
    };
}

/** A Docker client's admission hooks: daemon identity, labelled-container emptiness, `rm -f` removal. */
export function dockerAdmissionHooks(docker: AdmissionDocker): AdmissionRunnerHooks {
    return { identity: () => docker.daemon(), assertEmpty: (instance, runner) => docker.assertEmpty(instance, runner), remove: id => docker.remove(id) };
}

