/** Shared steps of the tests that kill a worker process while it drives a Fly agent run (see flyCrashWorker.ts). */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalMachines } from './flyLocalMachines.ts';

const workerFixture = fileURLToPath(new URL('./flyCrashWorker.ts', import.meta.url));

export async function waitFor(condition: () => boolean, what: string, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting until ' + what);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

export function machinesRoot(t: { after(fn: () => void): void }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-crash-'));
    const api = new LocalMachines(root);
    t.after(() => { api.cleanup(); fs.rmSync(root, { recursive: true, force: true }); });
    return { root, api };
}

/**
 * A worker process starts the task's agent on a Machine and is SIGKILLed while it drives the running
 * agent, as when the control plane dies. Returns the Machine and the worker's output.
 */
export async function killWorkerMidRun(t: { after(fn: () => void): void }, root: string, api: LocalMachines, taskId: string, guestOrphanTimeoutMs?: number) {
    // One process (no tsx CLI wrapper), so SIGKILL ends the worker itself.
    const args = ['--import', 'tsx', workerFixture, root, taskId, ...(guestOrphanTimeoutMs ? [String(guestOrphanTimeoutMs)] : [])];
    const worker = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    worker.stdout.on('data', chunk => { output += chunk; });
    worker.stderr.on('data', chunk => { output += chunk; });
    const exited = once(worker, 'exit');
    t.after(() => { worker.kill('SIGKILL'); });

    // The worker creates the Machine, opens the start gate and keeps probing the running agent.
    let id = '';
    await waitFor(() => {
        id = api.machines()[0]?.id ?? '';
        return !!id && api.status(id) === 'running' && fs.existsSync(path.join(api.runDir(id), 'seen'));
    }, 'the worker drives a running agent: ' + output);
    worker.kill('SIGKILL');
    await exited;
    return { id, output: () => output };
}
