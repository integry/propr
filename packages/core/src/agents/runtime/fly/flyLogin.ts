import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import logger from '../../../utils/logger.js';
import {
    assertRemoteLoginPath, parseRemoteFileReply, REMOTE_FILE_READ_SCRIPT, REMOTE_LOGIN_COLUMNS, REMOTE_LOGIN_HOME, REMOTE_LOGIN_ROWS,
    REMOTE_LOGIN_SLOT_WAIT_MS, remoteLoginEnvironment, remoteLoginFileDirectories, remoteLoginFiles,
    RemoteLoginCapacityError, RemoteLoginCleanupError, shellQuote, type RemoteLoginProcess, type RemoteLoginRequest,
} from '../remoteLogin.js';
import { MachineCreateUnconfirmedError, MachineNotFoundAfterCreateError, type MachineLaunch, type MachinesApi } from './api.js';
import { deleteFlyMachine, FlyMachineSlot, retainedMachineChecks } from './capacity.js';
import type { FlyConfig } from './config.js';
import { ownFlyLoginMachine, reclaimLeftoverFlyLoginMachines } from './flyLoginLeftovers.js';
import { machineLimitRefusal } from './machineLimit.js';

/** A lost reply can leave the login relay running even without a capacity cap.
 * Match only this request's UUID and never dispatch a second create here. */
function unconfirmedLogin(api: MachinesApi, app: string, name: string): RemoteLoginCleanupError {
    const since = performance.now();
    return new RemoteLoginCleanupError(async () => {
        const id = await api.find(name);
        if (id) return deleteFlyMachine(api, id, { app, run: 'agent-login' });
        if (performance.now() - since < retainedMachineChecks.lostCreateWindowMs) throw new Error('Waiting for login Machine creation to settle');
    });
}

/** Login Machines are named apart from agent (`propr-<uuid>`) and build (`propr-build-`) Machines. */
export const FLY_LOGIN_PREFIX = 'propr-login-';
/** Where the relay keeps the terminal transcript, the input FIFO and the exit status. */
export const FLY_LOGIN_DIR = '/run/propr-login';
/** The login CLI is killed after this long even if ProPR never comes back to destroy the Machine. */
const LOGIN_HARD_LIMIT_SECONDS = 20 * 60;
/** After the CLI exits the Machine waits this long for the credential copy, then stops (and auto-destroys). */
const COLLECT_WINDOW_SECONDS = 15 * 60;
/** A non-interactive command's output is read as soon as it exits: its Machine stops this long after. */
const COMMAND_COLLECT_WINDOW_SECONDS = 60;
/** Slack for the relay's own setup and Fly's stop and auto-destroy on top of a Machine's backstop. */
const LIFETIME_SLACK_SECONDS = 60;

/**
 * The relay's backstop: how long the command may run and how long the Machine
 * then waits for ProPR to collect its files. An interactive login gets a user's
 * time; a command with its own `timeLimitMs` (the usage probe) gets that.
 */
export function flyLoginLimits(request: Pick<RemoteLoginRequest, 'timeLimitMs'>): { commandSeconds: number; collectSeconds: number } {
    const limit = request.timeLimitMs;
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return { commandSeconds: LOGIN_HARD_LIMIT_SECONDS, collectSeconds: COLLECT_WINDOW_SECONDS };
    return { commandSeconds: Math.min(LOGIN_HARD_LIMIT_SECONDS, Math.max(1, Math.ceil(limit / 1000))), collectSeconds: COMMAND_COLLECT_WINDOW_SECONDS };
}

/** The longest a login or probe Machine can exist: boot, its backstop, and the stop. Past it no live session uses it. */
export function flyLoginLifetimeMs(config: Pick<FlyConfig, 'bootTimeout'>, request: Pick<RemoteLoginRequest, 'timeLimitMs'>): number {
    const { commandSeconds, collectSeconds } = flyLoginLimits(request);
    return config.bootTimeout + (commandSeconds + collectSeconds + LIFETIME_SLACK_SECONDS) * 1000;
}

/**
 * Destroys `propr-login-*` Machines an earlier (or crashed) process left: see
 * `flyLoginLeftovers.ts`. Run at startup and before each login or probe takes
 * a slot. Never throws.
 */
export function reclaimLeftoverLoginMachines(api: MachinesApi, config: Pick<FlyConfig, 'app' | 'bootTimeout'>): Promise<number> {
    return reclaimLeftoverFlyLoginMachines(api, config, { prefix: FLY_LOGIN_PREFIX, legacyLifetimeMs: flyLoginLifetimeMs(config, {}) });
}
const OUTPUT_CHUNK_BYTES = 48 * 1024;
const FLY_LOGIN_PATH = `${REMOTE_LOGIN_HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
const LIVE_STATES = new Set(['created', 'starting', 'started', 'stopping', 'stopped', 'suspending', 'suspended', 'replacing', 'updating']);

export interface FlyLoginOptions {
    pollMs?: number;
    slotWaitMs?: number;
    /** How often a full Machine inventory is rechecked within the slot wait. */
    capacityPollMs?: number;
    /** Consecutive failed polls tolerated once the Machine answered (before that, `config.bootTimeout` applies). */
    maxPollFailures?: number;
}

/**
 * The Machine's process: the login CLI under `script` (a PTY, transcript in
 * `out`), reading keystrokes from a FIFO that the shell holds open so the CLI
 * never sees EOF between inputs. The worker reads the transcript and writes
 * input through the Machines exec API; Machines have no interactive console
 * over the public API.
 */
export function flyLoginRelayScript(request: Pick<RemoteLoginRequest, 'command' | 'environment' | 'directories' | 'files' | 'timeLimitMs'> & Partial<Pick<RemoteLoginRequest, 'agentType'>>): string {
    const { commandSeconds, collectSeconds } = flyLoginLimits(request);
    const directories = request.directories.map(assertRemoteLoginPath);
    // Uploaded files arrive root-owned with the Machine; hand them and the directories Fly created for them to the agent user.
    // Fly does not reliably apply the requested mode (credential copies arrived 0755), so set it here as well.
    const uploads = remoteLoginFiles(request);
    const files = uploads.map(file => file.path);
    const created = remoteLoginFileDirectories(files);
    const owned = [...created, ...files];
    const cli = ['/usr/local/bin/su-exec', 'node', 'env', '-i', ...remoteLoginEnvironment(request, FLY_LOGIN_PATH), ...request.command]
        .map(shellQuote).join(' ');
    // `script` cannot copy a size from its FIFO stdin, so size the PTY before
    // the CLI starts: a 0-column terminal makes the CLIs wrap sign-in URLs.
    const login = `stty cols ${REMOTE_LOGIN_COLUMNS} rows ${REMOTE_LOGIN_ROWS} 2>/dev/null; exec ${cli}`;
    const d = FLY_LOGIN_DIR;
    return [
        'set -u',
        'umask 077',
        `mkdir -p ${d}`,
        `mkfifo ${d}/in`,
        `: > ${d}/out`,
        ...(owned.length ? [`chown node:node ${owned.map(shellQuote).join(' ')}`] : []),
        ...(created.length ? [`chmod 700 ${created.map(shellQuote).join(' ')}`] : []),
        ...uploads.map(file => `chmod ${file.mode} ${shellQuote(file.path)}`),
        ...(directories.length ? [`/usr/local/bin/su-exec node mkdir -p -m 700 ${directories.map(shellQuote).join(' ')}`] : []),
        `timeout ${commandSeconds} script -qfec ${shellQuote(login)} ${d}/out < ${d}/in > /dev/null 2>&1 &`,
        'pid=$!',
        `echo "$pid" > ${d}/pid`,
        `exec 3> ${d}/in`,
        'wait "$pid"; code=$?',
        `echo "$code" > ${d}/exit.tmp && mv ${d}/exit.tmp ${d}/exit`,
        'exec 3>&-',
        `sleep ${collectSeconds}`,
    ].join('\n');
}

const POLL_SCRIPT = 'if [ -f "$1/exit" ]; then cat "$1/exit"; else echo -; fi; tail -c +"$2" "$1/out" 2>/dev/null | head -c "$3" | base64 -w0';
const INPUT_SCRIPT = 'printf "%s" "$2" > "$1/in"';
const KILL_SCRIPT = 'kill "$(cat "$1/pid")" 2>/dev/null || true';

/** `<exit code or ->\n<base64 chunk>` from {@link POLL_SCRIPT}. */
export function parseFlyLoginPoll(stdout: string): { exitCode?: number; chunk: Buffer } {
    const newline = stdout.indexOf('\n');
    const status = (newline < 0 ? stdout : stdout.slice(0, newline)).trim();
    const encoded = newline < 0 ? '' : stdout.slice(newline + 1).trim();
    const chunk = Buffer.from(encoded, 'base64');
    if (chunk.toString('base64') !== encoded) throw new Error('Invalid Fly login transcript chunk');
    if (status === '-') return { chunk };
    if (!/^\d{1,3}$/.test(status)) throw new Error('Invalid Fly login exit status');
    return { exitCode: Number(status), chunk };
}

async function liveMachines(api: MachinesApi): Promise<number> {
    const machines = await api.list!('');
    return machines.filter(machine => !machine.state || LIVE_STATES.has(machine.state)).length;
}

interface InventoryWait {
    signal: AbortSignal; cancel: AbortSignal; pollMs: number; waitMs: number; onWaiting: () => void;
    /** Machines that must remain free after this one is created. */
    spare?: number;
}

/**
 * Waits until the app has fewer than `PROPR_FLY_MACHINES_MAX` live Machines.
 * Slot accounting is per process, so Machines another process (the worker)
 * created only show in Fly's inventory: it is rechecked every `pollMs` until
 * `signal` (the login's cancellation plus the slot-wait deadline the local
 * slot acquisition also used) ends the wait.
 */
async function waitForFreeMachine(api: MachinesApi, config: FlyConfig, { signal, cancel, pollMs, waitMs, onWaiting, spare = 0 }: InventoryWait) {
    if (config.maxMachines === undefined || !api.list) return;
    let waited = false;
    for (;;) {
        const live = await liveMachines(api);
        cancel.throwIfAborted();
        if (live + spare < config.maxMachines) return;
        if (!waited) { waited = true; onWaiting(); }
        try { await delay(pollMs, undefined, { signal }); }
        catch {
            cancel.throwIfAborted();
            throw new RemoteLoginCapacityError(`No Fly Machine is free for the login: ${live} of ${config.maxMachines} Machines (PROPR_FLY_MACHINES_MAX) `
                + `exist in app ${config.app} and none was freed within ${Math.round(waitMs / 1000)}s. Wait for a running task to finish and try again.`);
        }
    }
}

/**
 * Runs the provider login CLI on an ephemeral Machine from the agent image. The
 * Machine holds a `PROPR_FLY_MACHINES_MAX` slot like a run and is destroyed
 * when the process is closed; if ProPR never returns, the relay ends the CLI
 * and the Machine stops and auto-destroys.
 */
export async function startFlyLogin(api: MachinesApi, config: FlyConfig, request: RemoteLoginRequest,
    { pollMs = 1000, slotWaitMs: defaultSlotWaitMs = REMOTE_LOGIN_SLOT_WAIT_MS, capacityPollMs = 2000, maxPollFailures = 10 }: FlyLoginOptions = {}): Promise<RemoteLoginProcess> {
    const slotWaitMs = request.slotWaitMs ?? defaultSlotWaitMs;
    const files = remoteLoginFiles(request).map(file => {
        if (file.content.includes(config.token)) throw new Error('Refusing to upload the Fly API credential');
        return { guest_path: file.path, mode: parseInt(file.mode, 8), raw_value: file.content.toString('base64') };
    });
    // A Machine an earlier process left would hold the slot (and a Machine) until its backstop ends.
    await reclaimLeftoverLoginMachines(api, config);
    request.signal.throwIfAborted();
    const name = FLY_LOGIN_PREFIX + randomUUID();
    const slot = new FlyMachineSlot(api, config, name, { run: 'agent-login' });
    const waitSignal = AbortSignal.any([request.signal, AbortSignal.timeout(slotWaitMs)]);
    try { await slot.acquire(waitSignal); }
    catch (error) {
        request.signal.throwIfAborted();
        throw new RemoteLoginCapacityError(`No Fly Machine is free for the login: all ${config.maxMachines} Machine slots (PROPR_FLY_MACHINES_MAX) `
            + `stayed in use for ${Math.round(slotWaitMs / 1000)}s (${(error as Error)?.name ?? 'timeout'}). Wait for a running task to finish and try again.`);
    }
    let id: string | undefined;
    let disown: (() => void) | undefined;
    try {
        // One deadline for both waits: the local slot and Fly's Machine inventory.
        await waitForFreeMachine(api, config, {
            signal: waitSignal, cancel: request.signal, pollMs: capacityPollMs, waitMs: slotWaitMs, spare: request.spareMachines,
            onWaiting: () => request.onProgress?.(`All ${config.maxMachines} Fly Machines are in use; waiting up to ${Math.round(slotWaitMs / 1000)}s for a free one…`),
        });
        request.signal.throwIfAborted();
        // Owned (and its lease renewed) before it exists, so no other process's sweep takes it for a leftover.
        disown = ownFlyLoginMachine(config.app, name);
        const expiresAt = String(Date.now() + flyLoginLifetimeMs(config, request));
        const launch: MachineLaunch = { name, skip_service_registration: true, skip_secrets: true, region: config.region, config: {
            image: config.image, guest: config.guest, metadata: { propr_run_id: name, propr_expires_at: expiresAt }, auto_destroy: true, restart: { policy: 'no' },
            processes: [{ user: 'root', ignore_app_secrets: true, entrypoint: ['/bin/sh', '-c'], cmd: [flyLoginRelayScript(request)] }], files,
        } };
        request.onProgress?.(`Starting a Fly Machine from ${config.image} for the login…`);
        // A slot this worker lost while stalled (its entry taken over) creates nothing.
        try { id = await slot.create(async () => { await slot.confirm(); request.signal.throwIfAborted(); return api.create(launch); }); }
        catch (error) {
            if (machineLimitRefusal(error)) {
                throw new RemoteLoginCapacityError('Fly refused the login Machine: the organization is at its machine limit (the Free Plan allows 3 Machines). '
                    + 'Wait for a running task to finish, or delete unused Machines, and try again.');
            }
            throw error;
        }
    } catch (error) {
        disown?.();
        void slot.releaseUndeleted(id);
        if (error instanceof MachineCreateUnconfirmedError || error instanceof MachineNotFoundAfterCreateError) {
            throw unconfirmedLogin(api, config.app, name);
        }
        throw error;
    }
    const machine = id;
    let closed: Promise<void> | undefined;
    const stopPolling = new AbortController();
    const close = () => closed ??= (async () => {
        stopPolling.abort();
        try { await slot.destroy(machine); }
        catch (error) {
            logger.warn({ app: config.app, machine, err: error }, 'Could not destroy the Fly Machine used for an agent login');
            void slot.releaseUndeleted(machine);
            throw new RemoteLoginCleanupError(() => deleteFlyMachine(api, machine, { app: config.app, run: 'agent-login' }));
        } finally {
            // Destroyed, or left to the next sweep (by its deadline, or its lapsed lease).
            disown?.();
        }
    })();
    const listeners: Array<(chunk: string) => void> = [];
    const buffered: string[] = [];
    const decoder = new TextDecoder();
    const emit = (chunk: string) => {
        if (!chunk) return;
        if (listeners.length === 0) buffered.push(chunk);
        else for (const listener of listeners) listener(chunk);
    };
    const exec = (args: string[]) => api.exec(machine, args, stopPolling.signal);
    const exited = (async () => {
        let offset = 0;
        let failures = 0;
        let answered = false;
        const bootDeadline = Date.now() + config.bootTimeout;
        while (!stopPolling.signal.aborted) {
            try {
                const result = await exec(['/bin/sh', '-c', POLL_SCRIPT, 'sh', FLY_LOGIN_DIR, String(offset + 1), String(OUTPUT_CHUNK_BYTES)]);
                if (result.exit_code !== 0) throw new Error(`Fly login poll exited with ${result.exit_code}`);
                const { exitCode, chunk } = parseFlyLoginPoll(result.stdout);
                answered = true;
                failures = 0;
                offset += chunk.length;
                emit(decoder.decode(chunk, { stream: true }));
                if (exitCode !== undefined && chunk.length === 0) {
                    emit(decoder.decode());
                    return exitCode;
                }
                if (chunk.length >= OUTPUT_CHUNK_BYTES) continue;
            } catch (error) {
                if (stopPolling.signal.aborted) break;
                failures++;
                if (answered ? failures > maxPollFailures : Date.now() > bootDeadline) {
                    throw new Error(`Lost the Fly login Machine ${machine}: ${(error as Error).message}`);
                }
            }
            await delay(pollMs, undefined, { signal: stopPolling.signal }).catch(() => {});
        }
        throw new Error('Fly login stopped');
    })();
    exited.catch(() => {});
    let inputs = Promise.resolve();
    return {
        location: `Fly Machine ${machine} in app ${config.app}`,
        onOutput(listener) {
            listeners.push(listener);
            for (const chunk of buffered.splice(0)) listener(chunk);
        },
        write(input) {
            const next = inputs.then(async () => {
                const result = await exec(['timeout', '5', '/bin/sh', '-c', INPUT_SCRIPT, 'sh', FLY_LOGIN_DIR, input]);
                if (result.exit_code !== 0) throw new Error('The login no longer accepts input');
            });
            inputs = next.catch(() => {});
            return next;
        },
        exited,
        kill() { void exec(['/bin/sh', '-c', KILL_SCRIPT, 'sh', FLY_LOGIN_DIR]).catch(() => {}); },
        async readFile(absolutePath) {
            const file = assertRemoteLoginPath(absolutePath);
            const result = await api.exec(machine, ['/bin/sh', '-c', REMOTE_FILE_READ_SCRIPT, 'sh', file]);
            if (result.exit_code !== 0) throw new Error(`Could not read ${file} from the login Machine`);
            return parseRemoteFileReply(result.stdout);
        },
        close,
    };
}
