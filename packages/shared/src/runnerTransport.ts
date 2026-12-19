/**
 * The dial-out runner transport: a runner behind NAT connects out to the
 * instance over a WebSocket and holds the connection. The WebSocket carries
 * an SSH session in which the API is the server (authenticated by the
 * instance host key the runner pinned at enrolment) and the runner is the
 * client (authenticated by the key it enrolled, as user = its runner id).
 *
 * After authenticating, the runner asks for a remote forward of the virtual
 * address {@link RUNNER_SESSION_FORWARD_HOST}:{@link RUNNER_SESSION_FORWARD_PORT}.
 * Nothing listens on the runner host for it: every protocol connection the
 * instance wants (one per worker driving the runner) arrives as a
 * `forwarded-tcpip` channel inside the session the runner opened, and carries
 * the JSON-lines runner protocol (see `runnerProtocol.ts`).
 *
 * A worker in another process than the API reaches the session through the
 * API's internal channel endpoint, signed with the shared system secret; the
 * API splices that WebSocket's bytes to a new channel on the runner's session.
 *
 * A runner also asks for a second remote forward,
 * {@link RUNNER_SESSION_FORWARD_HOST}:{@link RUNNER_SESSION_PROBE_PORT}: a
 * channel on it answers only `probe-image` requests (no `hello`), and never
 * replaces the protocol connection a worker drives runs over. The connection
 * test probes a runner through it ({@link runnerInternalProbePath} from another
 * process). A runner that does not offer this version of the forward cannot be verified.
 */
import { RUNNER_PROTOCOL_VERSION } from './runnerProtocol.js';

/** Path of the WebSocket a runner connects to (under `/api` so proxies that route only `/api/*` carry it). */
export const RUNNER_CONNECT_PATH = '/api/runners/connect';

/** WebSocket subprotocol of the runner session: SSH bytes in binary frames. */
export const RUNNER_SESSION_SUBPROTOCOL = 'propr-runner-ssh.v1';

export type RunnerChannelKind = 'channel' | 'probe' | 'login';

/** Prefix shared by the internal endpoints that reach the runner's session. */
export const RUNNER_INTERNAL_CHANNEL_PATH_PREFIX = '/api/internal/runners/';

/** Internal channel path for a runner id. */
export function runnerInternalChannelPath(runnerId: string): string {
    return `${RUNNER_INTERNAL_CHANNEL_PATH_PREFIX}${encodeURIComponent(runnerId)}/channel`;
}

/** Internal path of a probe channel (see {@link RUNNER_SESSION_PROBE_PORT}) for a runner id. */
export function runnerInternalProbePath(runnerId: string): string {
    return `${RUNNER_INTERNAL_CHANNEL_PATH_PREFIX}${encodeURIComponent(runnerId)}/probe`;
}

export function runnerInternalLoginPath(runnerId: string): string {
    return `${RUNNER_INTERNAL_CHANNEL_PATH_PREFIX}${encodeURIComponent(runnerId)}/login`;
}

/** The runner id and channel kind of an internal channel or probe path, or null when the path is neither. */
export function parseRunnerInternalPath(path: string): { runnerId: string; kind: RunnerChannelKind } | null {
    if (!path.startsWith(RUNNER_INTERNAL_CHANNEL_PATH_PREFIX)) return null;
    const match = /^([^/]+)\/(channel|probe|login)$/.exec(path.slice(RUNNER_INTERNAL_CHANNEL_PATH_PREFIX.length));
    if (!match) return null;
    try {
        return { runnerId: decodeURIComponent(match[1]), kind: match[2] as RunnerChannelKind };
    } catch {
        return null;
    }
}

/** The runner id in an internal channel path, or null when the path is not one. */
export function parseRunnerInternalChannelPath(path: string): string | null {
    if (!path.startsWith(RUNNER_INTERNAL_CHANNEL_PATH_PREFIX)) return null;
    const rest = path.slice(RUNNER_INTERNAL_CHANNEL_PATH_PREFIX.length);
    const match = /^([^/]+)\/channel$/.exec(rest);
    if (!match) return null;
    try {
        return decodeURIComponent(match[1]);
    } catch {
        return null;
    }
}

/** Headers carrying the signature of an internal channel request. */
export const RUNNER_CHANNEL_TIMESTAMP_HEADER = 'x-propr-runner-channel-timestamp';
export const RUNNER_CHANNEL_SIGNATURE_HEADER = 'x-propr-runner-channel-signature';
/** How far an internal channel request's timestamp may be from the API's clock. */
export const RUNNER_CHANNEL_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

/** The text an internal channel request signs (HMAC-SHA256 with `SYSTEM_TASK_SECRET`). */
export function runnerChannelSignaturePayload(runnerId: string, timestamp: number | string): string {
    return `propr-runner-channel\n${runnerId}\n${timestamp}`;
}

/** The virtual address of the runner's remote forward; never bound to a socket on either side. */
export const RUNNER_SESSION_FORWARD_HOST = 'propr-runner';
export const RUNNER_SESSION_FORWARD_PORT = 1;
/**
 * Probe channels have no hello: the virtual port advertises the runner protocol version.
 * In particular, a pre-release v1 runner offering probes on port 2 must not appear ready
 * when the worker would reject its v1 hello. The worker's own forward stays stable.
 */
export const RUNNER_SESSION_PROBE_PORT = RUNNER_SESSION_FORWARD_PORT + RUNNER_PROTOCOL_VERSION;
/** Dedicated virtual forward; advertises isolated login support without using the primary channel. */
export const RUNNER_SESSION_LOGIN_PORT = 100 + RUNNER_PROTOCOL_VERSION;
export const ISOLATED_RUNNER_LOGIN_PREFIX = 'isolated-login-';
export const isIsolatedRunnerLogin = (runId: string): boolean => /^isolated-login-[0-9a-f]{20}$/.test(runId);

/** How often each side of a session sends a keepalive when the session is otherwise quiet. */
export const DEFAULT_RUNNER_KEEPALIVE_INTERVAL_MS = 15_000;
/** Keepalives that may go unanswered before the session is closed as silent. */
export const DEFAULT_RUNNER_KEEPALIVE_COUNT_MAX = 3;

/** WebSocket close codes of the runner session. */
export const RUNNER_SESSION_CLOSE = {
    /** The API process is stopping (restart, deploy or idle shutdown): reconnect with backoff. */
    serverStopping: 1012,
    /** The instance could not check the runner (its database or Redis failed): reconnect with backoff. */
    unavailable: 1011,
    /** The runner was refused: wrong key, unknown, not enrolled or revoked. Reconnecting will not help. */
    refused: 4403,
    /** Another session of the same runner replaced this one. */
    replaced: 4409,
    /** The session went silent past the keepalive timeout. */
    silent: 4408,
} as const;

/** Redis key recording which API process holds a runner's session. */
export function runnerSessionHolderKey(runnerId: string): string {
    return `propr:runner-session:${runnerId}`;
}

/** What the API process holding a runner's session records about it. */
export interface RunnerSessionHolderRecord {
    runnerId: string;
    /** Unique per session, so only the holder that wrote a record removes it. */
    sessionId: string;
    /** The API process (`<host>:<pid>`). */
    holder: string;
    /** Internal base URL other processes reach this API process at. */
    url: string;
    connectedAt: number;
}

/** Environment variables `propr runner join` reads when no argument names them. */
export const RUNNER_JOIN_URL_ENV = 'PROPR_RUNNER_URL';
export const RUNNER_JOIN_TOKEN_ENV = 'PROPR_RUNNER_TOKEN';

function writeUint32(target: number[], value: number): void {
    target.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function writeSshString(target: number[], value: Uint8Array | string): void {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    writeUint32(target, bytes.length);
    for (const byte of bytes) target.push(byte);
}

/** The SSH wire blob of an Ed25519 public key (`string "ssh-ed25519" || string key`). */
export function sshEd25519PublicBlob(publicKey: Uint8Array): Uint8Array {
    if (publicKey.length !== 32) throw new Error('An Ed25519 public key is 32 bytes');
    const out: number[] = [];
    writeSshString(out, 'ssh-ed25519');
    writeSshString(out, publicKey);
    return Uint8Array.from(out);
}

/** The 32 key bytes of an SSH Ed25519 public key blob, or null when it is not one. */
export function parseSshEd25519PublicBlob(blob: Uint8Array): Uint8Array | null {
    const readUint32 = (at: number) => ((blob[at] << 24) | (blob[at + 1] << 16) | (blob[at + 2] << 8) | blob[at + 3]) >>> 0;
    if (blob.length !== 4 + 11 + 4 + 32) return null;
    if (readUint32(0) !== 11 || new TextDecoder().decode(blob.subarray(4, 15)) !== 'ssh-ed25519') return null;
    if (readUint32(15) !== 32) return null;
    return blob.slice(19, 51);
}

/**
 * The body of an unencrypted OpenSSH (`openssh-key-v1`) Ed25519 private key,
 * to be base64-encoded between `-----BEGIN OPENSSH PRIVATE KEY-----` lines.
 * `checkInt` is any 32-bit value; it lets a reader detect a wrong passphrase.
 */
export function opensshEd25519PrivateKeyBody(seed: Uint8Array, publicKey: Uint8Array, checkInt: number, comment = ''): Uint8Array {
    if (seed.length !== 32 || publicKey.length !== 32) throw new Error('An Ed25519 key is 32 bytes');
    const privatePart: number[] = [];
    writeUint32(privatePart, checkInt);
    writeUint32(privatePart, checkInt);
    writeSshString(privatePart, 'ssh-ed25519');
    writeSshString(privatePart, publicKey);
    writeSshString(privatePart, Uint8Array.from([...seed, ...publicKey]));
    writeSshString(privatePart, comment);
    for (let pad = 1; privatePart.length % 8 !== 0; pad++) privatePart.push(pad);
    const out: number[] = [...new TextEncoder().encode('openssh-key-v1'), 0];
    writeSshString(out, 'none');
    writeSshString(out, 'none');
    writeSshString(out, '');
    writeUint32(out, 1);
    writeSshString(out, sshEd25519PublicBlob(publicKey));
    writeSshString(out, Uint8Array.from(privatePart));
    return Uint8Array.from(out);
}
