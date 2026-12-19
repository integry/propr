import { createHmac, timingSafeEqual } from 'node:crypto';
import WebSocket, { createWebSocketStream } from 'ws';
import {
    RUNNER_CHANNEL_SIGNATURE_HEADER,
    RUNNER_CHANNEL_SIGNATURE_WINDOW_MS,
    RUNNER_CHANNEL_TIMESTAMP_HEADER,
    runnerChannelSignaturePayload,
    runnerInternalChannelPath,
    runnerInternalProbePath,
    runnerInternalLoginPath,
    type RunnerChannelKind,
    trimTrailingSlashes,
    type InstanceSideChannel,
    type RunnerImageProbe,
} from '@propr/shared';
import { getProcessRunnerSessionHub, RunnerNotConnectedError, RunnerProbeUnsupportedError, RunnerLoginChannelUnsupportedError, type RunnerSessionHub } from './runnerSessionHub.js';
import type { RunnerSessionDirectory } from './runnerSessionDirectory.js';
import { createInstanceStreamChannel } from './runnerStreamChannel.js';

/**
 * How a worker reaches a dial-out runner's session. In the API process that
 * holds the session (a worker inside the all-in-one process) the channel is
 * opened in-process. Otherwise the worker looks up the holder in the session
 * directory and opens the API's internal channel endpoint, signed with
 * `SYSTEM_TASK_SECRET`; the API splices it to a new channel on the session.
 */

function channelSecret(environment: NodeJS.ProcessEnv): string {
    const secret = environment.SYSTEM_TASK_SECRET?.trim();
    if (!secret) throw new Error('SYSTEM_TASK_SECRET must be set for a worker to reach a runner through the API');
    return secret;
}

export function signRunnerChannelRequest(runnerId: string, timestamp: number, secret: string): string {
    return createHmac('sha256', secret).update(runnerChannelSignaturePayload(runnerId, timestamp)).digest('hex');
}

/** Whether an internal channel request carries a current signature for `runnerId`. */
export function verifyRunnerChannelRequest(
    runnerId: string,
    headers: Record<string, string | string[] | undefined>,
    environment: NodeJS.ProcessEnv = process.env,
    now: number = Date.now(),
): boolean {
    const secret = environment.SYSTEM_TASK_SECRET?.trim();
    if (!secret) return false;
    const header = (name: string) => {
        const value = headers[name];
        return Array.isArray(value) ? value[0] : value;
    };
    const timestamp = Number(header(RUNNER_CHANNEL_TIMESTAMP_HEADER));
    const signature = header(RUNNER_CHANNEL_SIGNATURE_HEADER) ?? '';
    if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > RUNNER_CHANNEL_SIGNATURE_WINDOW_MS) return false;
    const expected = Buffer.from(signRunnerChannelRequest(runnerId, timestamp, secret));
    const presented = Buffer.from(signature);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
}

export interface OpenRunnerChannelOptions {
    /** Where the session holders are recorded. */
    directory: RunnerSessionDirectory;
    /** The hub of this process, when it runs the API (defaults to the process hub). */
    hub?: RunnerSessionHub;
    environment?: NodeJS.ProcessEnv;
    now?: () => number;
    /** How long to wait for the API to accept the channel. */
    timeoutMs?: number;
}

/** The internal API URL the worker reaches (`PROPR_INTERNAL_API_URL`). */
function internalApiUrl(environment: NodeJS.ProcessEnv): string {
    return trimTrailingSlashes(environment.PROPR_INTERNAL_API_URL || 'http://api:4000');
}

function webSocketUrl(base: string, path: string): string {
    const url = new URL(path, `${base}/`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
}

/** HTTP status the API refuses a probe channel upgrade with when the runner offers none. */
export const RUNNER_PROBE_UNSUPPORTED_STATUS = 501;
export const RUNNER_LOGIN_UNSUPPORTED_STATUS = 501;

async function openKind(runnerId: string, kind: RunnerChannelKind, options: OpenRunnerChannelOptions): Promise<InstanceSideChannel> {
    const hub = options.hub ?? getProcessRunnerSessionHub();
    if (hub?.hasSession(runnerId)) return createInstanceStreamChannel(await hub.openStream(runnerId, kind));
    const record = await options.directory.lookup(runnerId);
    if (!record) throw new RunnerNotConnectedError(runnerId);
    const environment = options.environment ?? process.env;
    const timestamp = (options.now ?? Date.now)();
    const base = record.url || internalApiUrl(environment);
    const path = kind === 'probe' ? runnerInternalProbePath(runnerId) : kind === 'login' ? runnerInternalLoginPath(runnerId) : runnerInternalChannelPath(runnerId);
    const socket = new WebSocket(webSocketUrl(base, path), {
        headers: {
            [RUNNER_CHANNEL_TIMESTAMP_HEADER]: String(timestamp),
            [RUNNER_CHANNEL_SIGNATURE_HEADER]: signRunnerChannelRequest(runnerId, timestamp, channelSecret(environment)),
        },
        handshakeTimeout: options.timeoutMs ?? 15_000,
        perMessageDeflate: false,
    });
    await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve());
        socket.once('unexpected-response', (_request, response) => {
            socket.terminate();
            if (response.statusCode === 404 || response.statusCode === 409) reject(new RunnerNotConnectedError(runnerId));
            else if (kind === 'probe' && response.statusCode === RUNNER_PROBE_UNSUPPORTED_STATUS) reject(new RunnerProbeUnsupportedError(runnerId));
            else if (kind === 'login' && response.statusCode === RUNNER_LOGIN_UNSUPPORTED_STATUS) reject(new RunnerLoginChannelUnsupportedError(runnerId));
            else reject(new Error(`The API refused the runner channel (HTTP ${response.statusCode})`));
        });
        socket.once('error', reject);
    });
    return createInstanceStreamChannel(createWebSocketStream(socket));
}

/**
 * Opens a runner protocol connection to `runnerId` for the instance side
 * (the worker driving its runs). Throws {@link RunnerNotConnectedError} when
 * no API process holds a session of that runner.
 */
export function openRunnerChannel(runnerId: string, options: OpenRunnerChannelOptions): Promise<InstanceSideChannel> {
    return openKind(runnerId, 'channel', options);
}

/** Opens only the dedicated interactive login channel; never falls back to the worker channel. */
export function openRunnerLoginChannel(runnerId: string, options: OpenRunnerChannelOptions): Promise<InstanceSideChannel> {
    return openKind(runnerId, 'login', options);
}

/** How a probe through the probe channel ended: the runner's outcome, or its refusal of the image. */
export type RunnerImageProbeOutcome = { ok: true; probe: RunnerImageProbe } | { ok: false; error: string };

/**
 * Probes `image` on a connected runner through its probe channel, beside (never
 * replacing) the protocol connection a worker drives its runs over: the runner
 * pulls the image by digest when missing and starts it with a trivial command.
 * Resolves with the runner's answer, an accepted probe or its refusal; throws
 * {@link RunnerNotConnectedError}, {@link RunnerProbeUnsupportedError} (a runner
 * that predates probe channels), or when the channel fails or times out.
 */
export async function probeRunnerAgentImage(
    runnerId: string, image: string, options: OpenRunnerChannelOptions & { probeTimeoutMs?: number },
): Promise<RunnerImageProbeOutcome> {
    const channel = await openKind(runnerId, 'probe', options);
    const timeoutMs = options.probeTimeoutMs ?? 10 * 60_000;
    try {
        return await new Promise<RunnerImageProbeOutcome>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Runner ${runnerId} did not answer the image probe within ${Math.round(timeoutMs / 1000)} s (a pull of the image may still be in progress on it; check again once it is done)`)), timeoutMs);
            timer.unref?.();
            channel.onMessage((message) => {
                if (message.type !== 'response' || message.id !== 1) return;
                clearTimeout(timer);
                resolve(message.ok ? { ok: true, probe: message.result as RunnerImageProbe } : { ok: false, error: message.error });
            });
            channel.onClose((reason) => {
                clearTimeout(timer);
                reject(new Error(`The probe channel to runner ${runnerId} closed before it answered: ${reason}`));
            });
            channel.send({ type: 'request', id: 1, request: { op: 'probe-image', image } });
        });
    } finally {
        channel.close('probe answered');
    }
}
