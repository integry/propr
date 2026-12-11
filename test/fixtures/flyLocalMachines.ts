/**
 * A Fly Machines API double that runs each agent Machine's real guest wrapper as a local, detached
 * Python process group, with its guest paths under one shared directory. Several worker processes
 * (and recovery in another process) therefore see the same Machines, and a Machine keeps running
 * when the worker that created it is killed, as on Fly.
 *
 * Differences from a real Machine: the agent command is a small script that waits for `finish` in
 * the shared directory (and optionally leaves a workspace result), privileged guest calls (chown,
 * mounts) are skipped, and a guest whose launch process returns counts as auto-destroyed.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MachinesHttpError, type MachineLaunch, type MachinesApi } from '../../packages/core/src/agents/runtime/fly/api.ts';
import { helper } from '../../packages/core/src/agents/runtime/fly/launch.ts';
import { AGENT, RUN, WRAPPER, wrapper } from '../../packages/core/src/agents/runtime/fly/wrapper.ts';

const AGENT_SCRIPT = String.raw`
import os, sys, time
machine, shared = sys.argv[1], sys.argv[2]
print('agent working', flush=True)
while not os.path.exists(os.path.join(shared, 'finish')):
    if os.path.exists(os.path.join(machine, 'destroyed')):
        sys.exit(137)
    time.sleep(.05)
if os.path.exists(os.path.join(shared, 'refresh-credentials')):
    # The CLI refreshed its OAuth login: the guest's copy now holds the only valid tokens.
    store = os.path.join(machine, 'fs', 'home', 'node', '.claude')
    os.makedirs(store, exist_ok=True)
    with open(os.path.join(store, '.credentials.json'), 'w') as f:
        f.write(open(os.path.join(shared, 'refresh-credentials')).read())
if os.path.exists(os.path.join(shared, 'leave-workspace-result')):
    result = os.path.join(machine, 'run', 'workspace')
    os.makedirs(result, exist_ok=True)
    with open(os.path.join(result, 'status'), 'w') as f:
        f.write('bundle test\n')
    with open(os.path.join(result, 'result.bundle'), 'wb') as f:
        f.write(b'local bundle')
print('agent done', flush=True)
`;

export class LocalMachines implements MachinesApi {
    /** Guest paths whose chunk reads fail, like a lost exec during collection. */
    failReads = new Set<string>();
    /** Fly's organization machine limit: a create past this many live Machines is refused (HTTP 422). */
    machineLimit?: number;
    /** The guest's orphan window, shortened for tests of the guest ending itself. */
    guestOrphanTimeoutMs?: number;
    /** Credential exports that fail, like a guest that cannot read its credential store. */
    failExports = false;
    /** Listings that fail before one succeeds, like the Machines API right after a control-plane restart. */
    failLists = 0;

    constructor(readonly root: string) {}

    dir(id: string) { return path.join(this.root, id); }
    runDir(id: string) { return path.join(this.dir(id), 'run'); }

    private translate(id: string, value: string) {
        if (value === RUN || value.startsWith(RUN + '/')) return this.runDir(id) + value.slice(RUN.length);
        if (value === WRAPPER) return path.join(this.dir(id), 'fly-run.py');
        if (value === AGENT) return path.join(this.dir(id), 'fly-agent.json');
        if (value.startsWith('/')) return path.join(this.dir(id), 'fs', value);
        return value;
    }

    private guest(id: string) {
        const dir = this.dir(id);
        // Only privilege calls are skipped: the run's files already belong to this user.
        return 'import os, pwd\nos.chown = lambda *args, **kwargs: None\npwd.getpwnam = lambda name: pwd.getpwuid(os.getuid())\n'
            + wrapper.replaceAll(RUN, this.runDir(id)).replaceAll(WRAPPER, path.join(dir, 'guest.py')).replaceAll(AGENT, path.join(dir, 'fly-agent.json'))
            + `\nif sys.argv[1] == 'launch':\n    Path(${JSON.stringify(path.join(dir, 'halted'))}).touch()\n`;
    }

    gone_(id: string) {
        return fs.existsSync(path.join(this.dir(id), 'destroyed')) || fs.existsSync(path.join(this.dir(id), 'halted'));
    }

    async create(launch: MachineLaunch) {
        if (this.machineLimit !== undefined && this.machines().filter(machine => !this.gone_(machine.id)).length >= this.machineLimit)
            throw new MachinesHttpError('POST', 422, 'could not reserve resource for machine: machine limit reached');
        const id = 'local-' + randomUUID().slice(0, 8);
        const dir = this.dir(id);
        fs.mkdirSync(this.runDir(id), { recursive: true });
        for (const file of launch.config.files) {
            const target = this.translate(id, file.guest_path);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, Buffer.from(file.raw_value, 'base64'), { mode: file.mode });
        }
        const input = path.join(this.runDir(id), 'input');
        const data = JSON.parse(fs.readFileSync(input, 'utf8'));
        if (this.guestOrphanTimeoutMs !== undefined) data.orphanTimeout = this.guestOrphanTimeoutMs;
        Object.assign(data, { command: ['/usr/bin/python3', '-I', '-c', AGENT_SCRIPT, dir, this.root], directories: [], owned: [], backupTmpfs: false, extensions: [] });
        fs.writeFileSync(input, JSON.stringify(data));
        fs.writeFileSync(path.join(dir, 'guest.py'), this.guest(id));
        fs.writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ id, name: launch.name, taskId: launch.config.metadata.propr_task_id, agent: launch.config.metadata.propr_agent }));
        // Detached and without pipes: the guest outlives the worker that created it.
        const guest = spawn('/usr/bin/python3', ['-I', path.join(dir, 'guest.py'), 'launch'], { detached: true, stdio: 'ignore' });
        fs.writeFileSync(path.join(dir, 'pid'), String(guest.pid));
        guest.unref();
        return id;
    }

    async exec(id: string, call: string[]) {
        if (this.gone_(id)) throw new Error('Fly Machines API POST returned HTTP 404');
        // Credential exports run the helper as the node user: here the same user.
        const args = call[0] === 'su-exec' && call[1] === 'node' ? call.slice(2) : call;
        if (args !== call && this.failExports) return { stdout: '', exit_code: 1 };
        const isHelper = helper.every((part, index) => args[index] === part);
        if (isHelper && args[3] === 'chunk' && this.failReads.has(args[4])) throw new Error('exec connection lost');
        const [command, ...rest] = isHelper ? ['/usr/bin/python3', ...args.slice(3)] : args;
        if (!isHelper && !['/usr/bin/touch', '/bin/rm', '/bin/mv'].includes(command)) throw new Error('Unexpected guest command ' + command);
        const guestArgs = rest.map(arg => this.translate(id, arg));
        if (isHelper) guestArgs.unshift('-I', path.join(this.dir(id), 'guest.py'));
        return await new Promise<{ stdout: string; exit_code: number }>(resolve => {
            execFile(command, guestArgs, { encoding: 'utf8' }, (error, stdout) => {
                const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
                resolve({ stdout, exit_code: code });
            });
        });
    }

    async signal(id: string, signal: NodeJS.Signals) {
        if (this.gone_(id)) throw new Error('Fly Machines API POST returned HTTP 404');
        process.kill(Number(fs.readFileSync(path.join(this.dir(id), 'pid'), 'utf8')), signal);
    }

    async destroy(id: string) {
        if (!fs.existsSync(this.dir(id))) return;
        fs.writeFileSync(path.join(this.dir(id), 'destroyed'), '');
        try { process.kill(-Number(fs.readFileSync(path.join(this.dir(id), 'pid'), 'utf8')), 'SIGKILL'); }
        catch { /* the guest already exited */ }
    }

    async gone(id: string) { return this.gone_(id); }
    async find() { return undefined; }
    async logs(): Promise<void> { throw new Error('no log stream'); }

    machines() {
        if (!fs.existsSync(this.root)) return [];
        return fs.readdirSync(this.root).filter(name => fs.existsSync(path.join(this.root, name, 'machine.json')))
            .map(name => JSON.parse(fs.readFileSync(path.join(this.root, name, 'machine.json'), 'utf8')) as { id: string; name: string; taskId?: string; agent?: string });
    }

    async list(prefix: string) {
        if (this.failLists > 0 && this.failLists--) throw new Error('Fly Machines API GET returned HTTP 503');
        return this.machines().filter(machine => machine.name.startsWith(prefix))
            .map(({ id, name, taskId, agent }) => ({ id, name, taskId, agent, state: this.gone_(id) ? 'destroyed' : 'started' }));
    }

    async listTaskMachines(taskId: string) {
        return this.machines().filter(machine => machine.taskId === taskId)
            .map(({ id, name }) => ({ id, name, state: this.gone_(id) ? 'destroyed' : 'started' }));
    }

    status(id: string) {
        try { return fs.readFileSync(path.join(this.runDir(id), 'status'), 'utf8').trim(); } catch { return undefined; }
    }

    /** The time without worker contact passes: what the guest last saw is moved into the past. */
    age(id: string, ms: number) {
        const then = new Date(Date.now() - ms);
        for (const name of ['seen', 'status']) {
            const file = path.join(this.runDir(id), name);
            if (fs.existsSync(file)) fs.utimesSync(file, then, then);
        }
    }

    /** Stops every guest still running (test cleanup). */
    cleanup() {
        for (const { id } of this.machines()) void this.destroy(id);
    }
}

/** Fly settings for runs against {@link LocalMachines}. */
export const localFlyEnv = (retentionSeconds = 900) => ({
    PROPR_FLY_APP: 'agents', PROPR_FLY_API_TOKEN: 'FlyV1 synthetic-worker-credential', PROPR_FLY_IMAGE: 'registry.fly.io/agents@sha256:test',
    PROPR_FLY_CREDENTIAL_RETENTION_SECONDS: String(retentionSeconds),
});
