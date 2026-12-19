import { claudeCodeConnectorEnvironment } from '@propr/shared';
import type { AgentType } from '../types.js';

/**
 * An interactive provider login (`claude auth login`, `codex login
 * --device-auth`, …) run on a remote agent runtime instead of a local Docker
 * container. The caller streams the terminal output to the browser, forwards
 * keystrokes, then copies the login files the provider manifest declares
 * back into the agent's credential store before closing the session, which
 * destroys the Sprite or Machine. A login runtime is never reused for a run.
 */

/** Home of the agent user on every remote runtime (and in the agent image). */
export const REMOTE_LOGIN_HOME = '/home/node';

export interface RemoteLoginRequest {
    agentType: AgentType;
    /** The provider CLI's login argv, run as the agent user with HOME=/home/node. */
    command: readonly string[];
    environment?: Readonly<Record<string, string>>;
    /** Absolute directories (under /home/node) the CLI writes its login to; created for the agent user before it starts. */
    directories: readonly string[];
    signal: AbortSignal;
    /** Status lines for the terminal while the runtime is prepared ("Waiting for a Sprite", …). */
    onProgress?: (message: string) => void;
    /**
     * Files (under /home/node) owned by the agent user before the CLI starts:
     * the credential copies a non-interactive command such as the Agent Tank
     * usage probe reads. Logins themselves upload nothing.
     */
    files?: readonly RemoteLoginFile[];
    /** How long to wait for a Sprite or Machine slot; {@link REMOTE_LOGIN_SLOT_WAIT_MS} when omitted. */
    slotWaitMs?: number;
    /**
     * Machines that must stay free for agent runs besides this one (Fly
     * Machines with `PROPR_FLY_MACHINES_MAX`). A background command sets it so
     * it never takes the last slot a queued run needs. Sprites logins use the
     * login Sprite that the task pool never counts, so they ignore it.
     */
    spareMachines?: number;
    /**
     * A non-interactive command's own time bound (the Agent Tank probe's
     * timeout). The Fly relay ends the command after it and stops the Machine
     * a minute after it exits, instead of an interactive login's limits.
     */
    timeLimitMs?: number;
}

/** One file a remote command finds in place when it starts. */
export interface RemoteLoginFile {
    /** Absolute path under /home/node. */
    path: string;
    content: Buffer;
    /** File mode; 0600 when omitted. */
    mode?: number;
}

export interface RemoteLoginProcess {
    /** Human-readable location, e.g. "Sprite propr-…" or "Fly Machine 1234 in app agents". */
    readonly location: string;
    /** Terminal output, in arrival order. Registered once by the session. */
    onOutput(listener: (chunk: string) => void): void;
    write(input: string): Promise<void>;
    /** Resolves with the CLI's exit code once it has exited; rejects when the runtime connection is lost. */
    readonly exited: Promise<number>;
    /** Stop the CLI (cancel, timeout). The runtime still has to be closed. */
    kill(): void;
    /** A regular file the login wrote, or undefined when it does not exist. */
    readFile(absolutePath: string): Promise<Buffer | undefined>;
    /** Destroy the Sprite or Machine. Idempotent. */
    close(): Promise<void>;
}

/** Teardown did not complete. Retry only the known resource, never the login. */
export class RemoteLoginCleanupError extends Error {
    constructor(readonly retry: () => Promise<void>) {
        super('The previous login could not be removed. Check the runtime and try again.');
        this.name = 'RemoteLoginCleanupError';
    }
}

/** No Sprite or Machine slot is free for the login within the wait; the message names the cap. */
export class RemoteLoginCapacityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RemoteLoginCapacityError';
    }
}

/** How long a login waits for a Sprite or Machine slot before it fails with the cap in the message. */
export const REMOTE_LOGIN_SLOT_WAIT_MS = 30_000;

/**
 * Terminal size of the login PTY. Wide enough that the CLIs' terminal UIs
 * never wrap or truncate a sign-in URL (an OAuth authorize URL is ~600
 * characters), so it reaches the session output on one line.
 */
export const REMOTE_LOGIN_COLUMNS = 1000;
export const REMOTE_LOGIN_ROWS = 40;

/** Sets the size on the actual PTY before OpenCode reads it to lay out its menu. */
export function sizeOpenCodeLoginPty(command: readonly string[]): string[] {
    return ['/bin/sh', '-c', `stty cols ${REMOTE_LOGIN_COLUMNS} rows ${REMOTE_LOGIN_ROWS} 2>/dev/null; exec "$@"`, 'sh', ...command];
}

/** Only absolute paths under the agent home, without traversal, are read from or created on the runtime. */
export function assertRemoteLoginPath(value: string): string {
    if (!value.startsWith(REMOTE_LOGIN_HOME + '/') || /[\0\r\n]/.test(value)
        || value.split('/').some(part => part === '..' || part === '.')) {
        throw new Error(`Invalid remote login path: ${value}`);
    }
    return value;
}

/** POSIX single-quoting for a shell word. */
export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

type LoginEnvironmentRequest = Pick<RemoteLoginRequest, 'environment'> & Partial<Pick<RemoteLoginRequest, 'agentType'>>;

/** `env` assignments for the login CLI: its fixed baseline and trusted provider policy win. */
export function remoteLoginEnvironment(request: LoginEnvironmentRequest, path: string): string[] {
    const fixed: Record<string, string> = {
        HOME: REMOTE_LOGIN_HOME, USER: 'node', LOGNAME: 'node', PATH: path, TERM: 'xterm-256color', LANG: 'C.UTF-8',
    };
    const entries = Object.entries({ ...request.environment, ...fixed, ...claudeCodeConnectorEnvironment(request.agentType) });
    for (const [name] of entries) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid login environment variable ${name}`);
    }
    return entries.map(([name, value]) => `${name}=${value}`);
}

/** Parses the `F:<base64>` / `M` reply of the file read helpers. */
export function parseRemoteFileReply(stdout: string): Buffer | undefined {
    const reply = stdout.trim();
    if (reply === 'M') return undefined;
    if (!reply.startsWith('F:')) throw new Error('Invalid remote login file reply');
    const encoded = reply.slice(2);
    const content = Buffer.from(encoded, 'base64');
    if (content.toString('base64') !== encoded) throw new Error('Invalid remote login file encoding');
    return content;
}

/** Shell that prints `F:<base64>` for a regular, non-symlink file and `M` otherwise. `$1` is the path. */
export const REMOTE_FILE_READ_SCRIPT = 'if [ -f "$1" ] && [ ! -L "$1" ]; then printf "F:"; base64 -w0 "$1"; else printf M; fi';

/**
 * Shell that writes base64 `$2` to `$1` with mode `$3` (octal), creating the
 * parent directories. Run as the agent user, so everything it creates is theirs.
 */
export const REMOTE_FILE_WRITE_SCRIPT = 'umask 077; mkdir -p "$(dirname "$1")" && printf %s "$2" | base64 -d > "$1" && chmod "$3" "$1"';

/** The validated files of a request, with their octal modes. */
export function remoteLoginFiles(request: Pick<RemoteLoginRequest, 'files'>): Array<{ path: string; content: Buffer; mode: string }> {
    return (request.files ?? []).map(file => ({
        path: assertRemoteLoginPath(file.path),
        content: file.content,
        mode: ((file.mode ?? 0o600) & 0o777).toString(8),
    }));
}

/** Directories between the agent home and each file (exclusive of the home), parents first. */
export function remoteLoginFileDirectories(paths: readonly string[]): string[] {
    const directories = new Set<string>();
    for (const file of paths) {
        const parts = assertRemoteLoginPath(file).slice(REMOTE_LOGIN_HOME.length + 1).split('/').slice(0, -1);
        for (let index = 1; index <= parts.length; index++) directories.add(`${REMOTE_LOGIN_HOME}/${parts.slice(0, index).join('/')}`);
    }
    return [...directories].sort((a, b) => a.split('/').length - b.split('/').length);
}
