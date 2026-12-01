import { parseBootstrapAdminUsernames } from '@propr/shared';
import logger from '../utils/logger.js';
import { toHttpOrigin, type FetchLike, type MinimalWebSocket, type RoutingFrame } from './routingWebSocketProtocol.js';

const WAKE_HINT_TIMEOUT_MS = 10_000;
const WAKE_HINT_RETRY_DELAY_MS = 60_000;

interface RoutingIdleWakeOptions {
    routingUrl: string;
    relayToken: string;
    wakeTarget?: string;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    now: () => number;
}

interface WakeOverflow {
    dropped: number;
    firstDroppedAt?: string;
    lastDroppedAt?: string;
}

/** The HTTP wake hint and the automatic replay confirmation on Connect's first hello. */
export class RoutingIdleWake {
    private failure: { detail: string; retryAt: number } | null = null;
    private socket: MinimalWebSocket | null = null;
    private confirmed = false;
    private readonly waiters = new Set<(confirmed: boolean) => void>();

    constructor(private readonly options: RoutingIdleWakeOptions) {}

    get wakeHintProblem(): string | null {
        // Surface failures in idle status, then unblock the detector so it can try another drain.
        return this.failure && this.options.now() < this.failure.retryAt ? this.failure.detail : null;
    }

    async sendWakeHint(nextDueAt: string | null): Promise<boolean> {
        const signal = AbortSignal.timeout(this.options.timeoutMs ?? WAKE_HINT_TIMEOUT_MS);
        let detail: string;
        try {
            const response = await this.relayRequest('POST', '/v1/wake-hint', { wake_at: nextDueAt }, signal);
            if (response.ok) {
                this.failure = null;
                return true;
            }
            detail = response.status === 404
                ? await this.handleMissingTarget(response, signal)
                : `wake hint returned HTTP ${response.status}`;
        } catch {
            detail = signal.aborted ? 'wake hint request timed out' : 'wake hint request failed';
        }
        this.failure = { detail, retryAt: this.options.now() + WAKE_HINT_RETRY_DELAY_MS };
        logger.warn({ nextDueAt, reason: detail }, 'Connect idle wake hint failed');
        return false;
    }

    private async handleMissingTarget(response: Response, signal: AbortSignal): Promise<string> {
        const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        signal.throwIfAborted();
        if (body?.error?.code !== 'wake_target_not_found') return 'wake hint returned HTTP 404';
        const prefix = 'wake target missing (HTTP 404 wake_target_not_found)';
        if (!this.options.wakeTarget) return `${prefix}. Register a wake target for this relay token`;

        try {
            const registered = await this.relayRequest('PUT', '/v1/wake-target', { url: this.options.wakeTarget }, signal);
            return registered.ok
                ? `${prefix}. Wake target re-registered. Retrying on a later idle drain`
                : `${prefix}. Re-registration returned HTTP ${registered.status}`;
        } catch {
            return `${prefix}. Re-registration ${signal.aborted ? 'timed out' : 'failed'}`;
        }
    }

    private async relayRequest(method: string, path: string, body: object, signal: AbortSignal): Promise<Response> {
        const fetcher = this.options.fetchImpl ?? fetch;
        const response = await fetcher(`${toHttpOrigin(this.options.routingUrl)}${path}`, {
            method,
            redirect: 'error',
            headers: { authorization: `Bearer ${this.options.relayToken}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        });
        signal.throwIfAborted();
        // Only the hint's 404 body distinguishes a missing wake target from an unsupported endpoint.
        if (method !== 'POST' || response.status !== 404) void response.body?.cancel().catch(() => undefined);
        return response;
    }

    opened(socket: MinimalWebSocket): void {
        this.socket = socket;
        this.confirmed = false;
    }

    closed(socket: MinimalWebSocket): void {
        if (socket === this.socket) {
            this.socket = null;
            this.confirmed = false;
        }
    }

    stopped(): void {
        this.socket = null;
        this.confirmed = false;
        this.resolveWaiters(false);
    }

    /** Also accepts a greeting that arrived before wake recovery finished reading the hint file. */
    waitForWakeStatus(): Promise<boolean> {
        if (this.confirmed) return Promise.resolve(true);
        return new Promise(resolve => this.waiters.add(resolve));
    }

    handleWakeStatus(frame: RoutingFrame & { replayQueued?: number; overflow?: WakeOverflow | null }, socket: MinimalWebSocket): void {
        if (socket !== this.socket || this.confirmed) return;
        const { replayQueued, overflow } = frame;
        if (typeof replayQueued !== 'number' || !Number.isSafeInteger(replayQueued) || replayQueued < 0) {
            logger.warn('Discarding malformed Connect wake status');
            return;
        }

        this.confirmed = true;
        this.resolveWaiters(true);
        logger.info({ replayQueued }, 'Connect confirmed automatic delivery replay on reconnect');
        if (overflow && Number.isSafeInteger(overflow.dropped) && overflow.dropped > 0) {
            logger.warn({ replayQueued, dropped: overflow.dropped }, 'Connect dropped deliveries while the instance was offline');
            void notifyWakeOverflow(overflow, frame.sentAt).catch((error: Error) => {
                logger.warn({ error: error.message }, 'Could not notify administrators about Connect delivery overflow');
            });
        }
    }

    private resolveWaiters(confirmed: boolean): void {
        for (const resolve of this.waiters) resolve(confirmed);
        this.waiters.clear();
    }
}

async function notifyWakeOverflow(overflow: WakeOverflow, sentAt?: string): Promise<void> {
    const { dropped, firstDroppedAt, lastDroppedAt } = overflow;
    const { db } = await import('../db/connection.js');
    const admins = await db('instance_members').distinct<{ github_user_id: string }[]>('github_user_id').where({ role: 'admin' });
    const userIds = new Set(admins.map(({ github_user_id }) => github_user_id));
    const bootstrapAdmins = parseBootstrapAdminUsernames(process.env.PROPR_ADMIN_USERS);
    if (bootstrapAdmins.length > 0) {
        const { resolveGitHubUserProfileByLogin } = await import('../services/githubUserProfileService.js');
        await Promise.all(bootstrapAdmins.map(async username => {
            const profile = await resolveGitHubUserProfileByLogin(username);
            if (profile?.login.toLowerCase() === username) userIds.add(profile.id);
        }));
    }
    if (userIds.size === 0) return;
    const recipients = Array.from(userIds, userId => ({ userId, pushEnabled: true }));
    const { createNotificationEvent } = await import('../services/notificationService.js');
    const episode = lastDroppedAt ?? sentAt ?? new Date().toISOString();
    await createNotificationEvent({
        deduplicationKey: `connect-wake-overflow:${firstDroppedAt ?? episode}:${episode}`,
        kind: 'system_failure',
        severity: 'warning',
        target: { type: 'system_failure', component: 'ProPR Connect', correlationId: episode },
        title: 'Connect dropped deliveries while ProPR was offline',
        body: `Connect's offline cache filled up and dropped ${dropped} GitHub ${dropped === 1 ? 'delivery' : 'deliveries'}. If you need the dropped events, redeliver them from GitHub.`,
        actions: ['dismiss'],
        metadata: { dropped },
    }, recipients);
}
