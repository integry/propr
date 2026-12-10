import { createHmac, timingSafeEqual } from 'node:crypto';
import WebSocket, { createWebSocketStream } from 'ws';
import {
    RUNNER_CHANNEL_SIGNATURE_HEADER,
    RUNNER_CHANNEL_SIGNATURE_WINDOW_MS,
    RUNNER_CHANNEL_TIMESTAMP_HEADER,
    runnerChannelSignaturePayload,
    runnerInternalChannelPath,
    type InstanceSideChannel,
} from '@propr/shared';
import { getProcessRunnerSessionHub, RunnerNotConnectedError, type RunnerSessionHub } from './runnerSessionHub.js';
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
    return (environment.PROPR_INTERNAL_API_URL || 'http://api:4000').replace(/\/+$/, '');
}

function webSocketUrl(base: string, path: string): string {
    const url = new URL(path, `${base}/`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
}

/**
 * Opens a runner protocol connection to `runnerId` for the instance side
 * (the worker driving its runs). Throws {@link RunnerNotConnectedError} when
 * no API process holds a session of that runner.
 */
export async function openRunnerChannel(runnerId: string, options: OpenRunnerChannelOptions): Promise<InstanceSideChannel> {
    const hub = options.hub ?? getProcessRunnerSessionHub();
    if (hub?.hasSession(runnerId)) return hub.openChannel(runnerId);
    const record = await options.directory.lookup(runnerId);
    if (!record) throw new RunnerNotConnectedError(runnerId);
    const environment = options.environment ?? process.env;
    const timestamp = (options.now ?? Date.now)();
    const base = record.url || internalApiUrl(environment);
    const socket = new WebSocket(webSocketUrl(base, runnerInternalChannelPath(runnerId)), {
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
            else reject(new Error(`The API refused the runner channel (HTTP ${response.statusCode})`));
        });
        socket.once('error', reject);
    });
    return createInstanceStreamChannel(createWebSocketStream(socket));
}
