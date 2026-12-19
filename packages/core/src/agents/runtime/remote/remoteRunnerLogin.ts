/**
 * An interactive agent login run on an enrolled `propr runner` (a remote
 * runner, or the runner of a provider-backed runner's machine), for an
 * instance with no local Docker daemon.
 *
 * The login is an ordinary run on the runner with an open stdin (`start` with
 * `interactiveStdin`, then `write-stdin`): the provider CLI runs as the agent
 * user under `script`, which gives it a PTY on a runner that has none to
 * offer, and the PTY's output streams back as the run's stdout. Once the CLI
 * exits, the login files are read back with `collect` and the run is removed.
 * Nothing is uploaded: the run carries no repository and no credential.
 */
import { randomUUID } from 'node:crypto';
import { DEFAULT_RUNNER_GRACE_MS, ISOLATED_RUNNER_LOGIN_PREFIX, type RunnerRunEvent, type RunnerRunSpec } from '@propr/shared';
import {
    RemoteLoginCleanupError, REMOTE_LOGIN_COLUMNS, REMOTE_LOGIN_HOME, REMOTE_LOGIN_ROWS, assertRemoteLoginPath, remoteLoginEnvironment, shellQuote,
    type RemoteLoginProcess, type RemoteLoginRequest,
} from '../remoteLogin.js';
import { startupStep } from '../startupStep.js';
import { RemoteRunnerTransportError, type RemoteRunnerConnection, type RunnerRunListener } from './runnerConnection.js';

/** PATH of the agent user in the agent image. */
export const RUNNER_LOGIN_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
/** Lease of a login run; renewed while the session lasts, so a lost instance leaves no login behind for long. */
export const RUNNER_LOGIN_LEASE_MS = 3 * 60_000;
/** How long a login may take before it is stopped (a person reads a URL and pastes a code back). */
export const RUNNER_LOGIN_LIMIT_MS = 20 * 60_000;
/** A `start` may pull the agent image first. */
const START_TIMEOUT_MS = 30 * 60_000;
/** Limit terminal text received before the owner's session can attach. */
export const MAX_PREATTACH_LOGIN_CHARS = 64 * 1024;
const TERMINAL_TRUNCATED = '[Earlier login output was dropped.]\n';

/** The runner cannot keep a run's stdin open (built before interactive logins). */
export class RunnerLoginUnsupportedError extends Error {
    readonly name = 'RunnerLoginUnsupportedError';
}

/**
 * The run's shell: create the login directories, then run the CLI under `script` (a PTY sized
 * wide enough that a sign-in URL is never wrapped), with only the login environment.
 */
export function runnerLoginScript(request: Pick<RemoteLoginRequest, 'command' | 'environment' | 'directories'>): string {
    const directories = request.directories.map(assertRemoteLoginPath);
    const cli = ['env', '-i', ...remoteLoginEnvironment(request, RUNNER_LOGIN_PATH), ...request.command].map(shellQuote).join(' ');
    const login = `stty cols ${REMOTE_LOGIN_COLUMNS} rows ${REMOTE_LOGIN_ROWS} 2>/dev/null; exec ${cli}`;
    return [
        'umask 077',
        ...(directories.length ? [`mkdir -p -m 700 ${directories.map(shellQuote).join(' ')}`] : []),
        `cd ${REMOTE_LOGIN_HOME}`,
        `exec script --echo=never -qfec ${shellQuote(login)} /dev/null`,
    ].join('\n');
}

/** The run spec of a login: the agent image as the agent user, no workspace, no uploads, the open network. */
export function runnerLoginSpec(runId: string, image: string, request: Pick<RemoteLoginRequest, 'command' | 'environment' | 'directories'>): RunnerRunSpec {
    return {
        profile: { image },
        name: runId,
        entrypoint: '/bin/sh',
        args: ['-c', runnerLoginScript(request)],
        stdin: true,
        workdir: REMOTE_LOGIN_HOME,
        user: 'node',
        workspace: { mode: 'none' },
        env: [],
        mounts: [],
        envFiles: [],
        network: { mode: 'bridge', name: 'bridge', policy: { mode: 'open' } },
        security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false },
        labels: { 'propr.agent-login': 'true' },
    };
}

export interface RunnerLoginContext {
    connection: Pick<RemoteRunnerConnection, 'ensure' | 'request' | 'register' | 'unregister' | 'hello' | 'connected' | 'disconnectedSince' | 'reapedRun'>;
    runnerId: string;
    isolatedChannel?: boolean;
    /** The agent image by digest the runner runs. */
    image: string;
    /** Records the start on the runner (an ephemeral runner takes exactly one run). */
    authorize(runId: string, ephemeral: boolean): Promise<void>;
    /** Where the login runs, for the terminal ("runner flym2 (machine runner pm-…)"). */
    location?: string;
    /** Stop renewing a provider claim before the first removal attempt. */
    onClosing?: () => void;
    /** Called once the login run is removed (a provider-backed runner releases its machine). */
    onClose?: () => Promise<void>;
    leaseMs?: number;
    graceMs?: number;
    limitMs?: number;
}

interface LoginRemoval {
    connection: RunnerLoginContext['connection'];
    runId: string;
    removed: AbortController;
    received: number;
    leaseMs: number;
    graceMs: number;
    release: RunnerLoginContext['onClose'];
}

/** The retained retry has no terminal listener, request, or user input. */
function removeLogin({ connection, runId, removed, received, leaseMs, graceMs, release }: LoginRemoval): Promise<void> {
    // Renewal has stopped. A later disconnect can extend the runner's lease again.
    const leaseEnd = Date.now() + leaseMs;
    const expired = () => Date.now() > Math.max(leaseEnd, connection.disconnectedSince ?? 0) + graceMs;
    const fenced = () => removed.signal.aborted || connection.reapedRun(runId) || (!connection.connected && expired());
    // Keep the stream offset across retries without retaining the login session.
    const gone = () => removed.abort();
    const watcher: RunnerRunListener = {
        received, onRemoved: gone, onReaped: gone,
        onEvent(event) { if (event.kind === 'lifecycle' && event.state === 'removed') gone(); },
        onReconnected(_state, _since, reaped) { if (reaped) gone(); },
    };
    let pending: Promise<void> | undefined;
    const retry = (): Promise<void> => pending ??= remove().catch(error => {
        pending = undefined;
        throw error;
    });
    async function remove() {
        if (!fenced()) {
            // Remove also cancels a registered run that has not finished starting.
            const timeout = AbortSignal.timeout(60_000);
            connection.register(runId, watcher);
            try {
                const signal = AbortSignal.any([removed.signal, timeout]);
                const result = await connection.request<'remove'>({ op: 'remove', runId }, { timeoutMs: 60_000, signal });
                // False acknowledges an already absent run.
                if (typeof result?.removed !== 'boolean') throw new Error('Missing removal acknowledgement');
            } catch {
                // A silent channel may still appear connected. An explicit backend
                // failure from a reachable runner leaves removal pending.
                if (!fenced() && !(timeout.aborted && expired())) throw new RemoteLoginCleanupError(retry);
            } finally {
                connection.unregister(runId);
            }
        }
        await release?.();
    }
    return retry();
}

/** Starts `request` as a run on the runner and returns it as a login process. */
export async function startRunnerLogin(context: RunnerLoginContext, request: RemoteLoginRequest): Promise<RemoteLoginProcess> {
    const { connection, runnerId } = context;
    const leaseMs = context.leaseMs ?? RUNNER_LOGIN_LEASE_MS;
    const { signal } = request;
    const expectedChannel = await startupStep(signal, () => connection.ensure());
    const hello = connection.hello;
    const requireNegotiatedChannel = () => {
        signal.throwIfAborted();
        if (expectedChannel.closed || connection.hello !== hello) {
            throw new RemoteRunnerTransportError(`Runner ${runnerId} connection changed during login startup. Retry the login.`);
        }
    };
    const capabilities = await connection.request<'capabilities'>({ op: 'capabilities' }, { timeoutMs: 30_000, signal, expectedChannel });
    requireNegotiatedChannel();
    if (capabilities.interactiveStdin !== true || capabilities.transientInteractiveOutput !== true) {
        throw new RunnerLoginUnsupportedError(`Runner ${runnerId} cannot run a private interactive login: its \`propr runner\` is older than this instance. `
            + 'Update the runner (for a provider-backed runner, its agent image), or use "Paste a key or token" instead.');
    }
    const runId = `${context.isolatedChannel ? ISOLATED_RUNNER_LOGIN_PREFIX : 'login-'}${randomUUID().replace(/-/g, '').slice(0, 20)}`;

    let closed: Promise<void> | undefined;
    let pending = '';
    let truncated = false;
    let listener: ((chunk: string) => void) | undefined;
    const output = (chunk: string) => {
        if (closed) return;
        if (listener) { listener(chunk); return; }
        const text = pending + chunk;
        truncated ||= text.length > MAX_PREATTACH_LOGIN_CHARS;
        pending = text.slice(-MAX_PREATTACH_LOGIN_CHARS);
    };
    let settle!: { resolve: (code: number) => void; reject: (error: Error) => void };
    const exited = new Promise<number>((resolve, reject) => { settle = { resolve, reject }; });
    exited.catch(() => undefined);
    let done = false;
    const finish = (code: number | Error) => {
        if (done) return;
        done = true;
        if (code instanceof Error) settle.reject(code); else settle.resolve(code);
    };
    const decoder = new TextDecoder();
    const removed = new AbortController();
    const onRemoved = (reason = 'removed') => {
        removed.abort();
        finish(new Error(`The login run on runner ${runnerId} was removed (${reason})`));
    };
    const events: RunnerRunListener = {
        onRemoved,
        received: 0,
        onEvent(event: RunnerRunEvent) {
            if (event.kind === 'output') output(decoder.decode(Buffer.from(event.dataBase64, 'base64'), { stream: true }));
            else if (event.kind === 'truncated') output(decoder.decode() + TERMINAL_TRUNCATED);
            else if (event.kind === 'lifecycle' && event.state === 'exited') finish(event.exitCode ?? 1);
            else if (event.kind === 'lifecycle' && event.state === 'removed') onRemoved(event.reason);
            else if (event.kind === 'startup' && event.step === 'pull' && event.status === 'started') request.onProgress?.(`Pulling the agent image on runner ${runnerId}…`);
        },
        onReconnected(state, _since, reaped) {
            if (reaped) return onRemoved('lease-expired');
            if (!state) finish(new Error(`Runner ${runnerId} no longer has the login run`));
        },
        onReaped() { onRemoved('lease-expired'); },
    };
    connection.register(runId, events);

    let dispatched = false;
    let accepted = false;
    let stopping = false;
    let renewing = false;
    const renewal = new AbortController();
    const timers: { renew?: NodeJS.Timeout; limit?: NodeJS.Timeout } = {};
    const stop = () => {
        if (done || closed || stopping) return;
        stopping = true;
        void connection.request<'stop'>({ op: 'stop', runId, signal: 'SIGTERM', timeoutMs: 5_000 }, { timeoutMs: 60_000 })
            .catch(() => { stopping = false; });
    };
    const onAbort = () => {
        if (accepted) stop();
        else void close().catch(() => undefined);
    };
    const close = () => closed ??= Promise.resolve().then(async () => {
        clearInterval(timers.renew);
        clearTimeout(timers.limit);
        renewal.abort();
        signal.removeEventListener('abort', onAbort);
        pending = '';
        listener = undefined;
        context.onClosing?.();
        connection.unregister(runId);
        try {
            if (dispatched) {
                await removeLogin({
                    connection, runId, removed, received: events.received, leaseMs,
                    graceMs: context.graceMs ?? DEFAULT_RUNNER_GRACE_MS,
                    release: context.onClose,
                });
            } else await context.onClose?.();
        } finally {
            finish(new Error('The login was closed'));
        }
    });

    try {
        await startupStep(signal, () => context.authorize(runId, hello?.ephemeral === true));
        signal.throwIfAborted();
        request.onProgress?.(`Starting the login on runner ${runnerId}…`);
        const spec = runnerLoginSpec(runId, context.image, request);
        requireNegotiatedChannel();
        signal.addEventListener('abort', onAbort, { once: true });
        dispatched = true;
        // The lease starts when the runner receives Start, before an image pull or container creation.
        timers.renew = setInterval(() => {
            if (closed || renewing) return;
            renewing = true;
            void connection.request<'renew-lease'>({ op: 'renew-lease', runId, leaseMs }, { timeoutMs: 30_000, signal: renewal.signal }).catch(() => undefined)
                .finally(() => { renewing = false; });
        }, Math.max(25, Math.floor(leaseMs / 3)));
        timers.renew.unref?.();
        await startupStep(signal, () => connection.request<'start'>({
            op: 'start', runId, spec, files: [], leaseMs, interactiveStdin: true,
        }, { timeoutMs: START_TIMEOUT_MS, signal, expectedChannel }));
        signal.throwIfAborted();
        accepted = true;
    } catch (error) {
        await close();
        throw error;
    }
    timers.limit = setTimeout(stop, context.limitMs ?? RUNNER_LOGIN_LIMIT_MS);
    timers.limit.unref?.();

    return {
        location: context.location ?? `runner ${runnerId}`,
        onOutput(next) {
            listener = next;
            const text = pending;
            pending = '';
            if (truncated) next(TERMINAL_TRUNCATED);
            truncated = false;
            if (text) next(text);
        },
        async write(input) {
            if (done) throw new Error('The login has ended');
            await connection.request<'write-stdin'>({ op: 'write-stdin', runId, dataBase64: Buffer.from(input).toString('base64') }, { timeoutMs: 30_000 });
        },
        exited,
        kill: stop,
        async readFile(absolutePath) {
            const path = assertRemoteLoginPath(absolutePath);
            const { files } = await connection.request<'collect'>({ op: 'collect', runId, files: [path] }, { timeoutMs: 120_000 });
            const file = files.find(item => item.path === path);
            return file?.contentBase64 ? Buffer.from(file.contentBase64, 'base64') : undefined;
        },
        close,
    };
}
