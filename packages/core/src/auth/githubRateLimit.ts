import { AsyncLocalStorage } from 'node:async_hooks';
import type { Octokit } from '@octokit/core';
import logger from '../utils/logger.js';

const LOG_INTERVAL_MS = 60_000;
const SNAPSHOT_INTERVAL_MS = 15_000;
const LOW_BUDGET_RATIO = 0.1;
const BUDGET_RESOURCES = ['core', 'graphql'] as const;
const RESOURCES = [...BUDGET_RESOURCES, 'secondary'] as const;
type Resource = typeof RESOURCES[number];
type Caller = 'daemon_poll' | 'merge_conflict_sweep' | 'pr_status_block' | 'pr_head' | 'pr_info' | 'commit_pr_lookup' | 'edited_comment' | 'label_sync';
export interface GitHubRateBudget {
    resource: 'core' | 'graphql';
    remaining: number;
    limit: number;
    resetAt: number;
}
type Window = { budget?: GitHubRateBudget; blockedUntil?: number };
type ReadSnapshot = (key: string) => Promise<string | null>;
type WriteSnapshot = (key: string, value: string) => Promise<unknown>;

const context = new AsyncLocalStorage<{ caller: Caller; background: boolean }>();
export function withGitHubCaller<T>(caller: Caller, run: () => T, background = context.getStore()?.background ?? false): T {
    return context.run({ caller, background }, run);
}

export class GitHubRateLimitError extends Error {
    constructor(readonly retryAt: number, cause?: unknown, readonly installationId?: string) {
        super(`GitHub API work deferred until ${new Date(retryAt).toISOString()}`, { cause });
        this.name = 'GitHubRateLimitError';
    }
}

function snapshotKey(resource: Resource, installationId: string | undefined): string {
    return `system:github-rate-budget:${installationId || 'configured'}:${resource}`;
}

export async function readGitHubRateBudgets(read: ReadSnapshot, installationId = process.env.GH_INSTALLATION_ID): Promise<GitHubRateBudget[]> {
    const snapshots = await Promise.all(BUDGET_RESOURCES.map(resource => read(snapshotKey(resource, installationId))));
    return snapshots.flatMap(value => {
        const budget = parseWindow(value)?.budget;
        return budget && budget.resetAt > Date.now() ? [budget] : [];
    });
}

function parseWindow(value: string | null): Window | undefined {
    if (!value) return undefined;
    try {
        const window = JSON.parse(value) as Window | null;
        if (!window || typeof window !== 'object') return undefined;
        const budget = window.budget;
        if (budget && (!(budget.resource === 'core' || budget.resource === 'graphql')
            || !Number.isSafeInteger(budget.remaining) || budget.remaining < 0
            || !Number.isSafeInteger(budget.limit) || budget.limit <= 0 || !Number.isSafeInteger(budget.resetAt))) return undefined;
        if (window.blockedUntil !== undefined && !Number.isSafeInteger(window.blockedUntil)) return undefined;
        return window;
    } catch {
        return undefined;
    }
}

/** Concurrent writers must preserve the lowest remaining count within a GitHub window. */
export const WRITE_GITHUB_RATE_WINDOW = `
local incoming = cjson.decode(ARGV[1])
local raw = redis.call('GET', KEYS[1])
if raw then
    local ok, previous = pcall(cjson.decode, raw)
    if ok and type(previous) == 'table' then
        local old, new = previous.budget, incoming.budget
        if old and (not new or old.resetAt > new.resetAt or
            (old.resetAt == new.resetAt and old.remaining < new.remaining)) then
            incoming.budget = old
        end
        incoming.blockedUntil = math.max(previous.blockedUntil or 0, incoming.blockedUntil or 0)
    end
end
local expiresAt = math.max(incoming.budget and incoming.budget.resetAt or 0, incoming.blockedUntil or 0)
return redis.call('SET', KEYS[1], cjson.encode(incoming), 'PXAT', expiresAt)
`;

function headerNumber(headers: Headers, key: string): number | undefined {
    const value = headers.get(key);
    if (!value || !/^\d+$/.test(value)) return undefined;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : undefined;
}

function isLow(budget?: GitHubRateBudget): boolean {
    return budget !== undefined && budget.remaining / budget.limit < LOW_BUDGET_RATIO;
}

export function getRateLimitDeferral(error: unknown, usesAppAuth: boolean): { deadline: number; exhausted: boolean } | undefined {
    const failure = error as {
        status?: number;
        message?: string;
        response?: { headers?: Record<string, string> };
        request?: { url?: string };
    };
    if (!failure.response || (usesAppAuth && failure.request?.url?.includes('/app/installations/'))) return;
    const headers = new Headers(failure.response.headers);
    const exhausted = headerNumber(headers, 'x-ratelimit-remaining') === 0;
    const reset = headerNumber(headers, 'x-ratelimit-reset');
    const retryAfter = headerNumber(headers, 'retry-after');
    const message = failure.message ?? '';
    if (failure.status !== 429 && !(failure.status === 403 &&
        (exhausted || retryAfter !== undefined || /rate limit/i.test(message)))) return;

    const now = Date.now();
    const deadline = exhausted || (retryAfter === undefined && !/secondary/i.test(message))
        ? Math.max(now + 1000, reset ? reset * 1000 : now + 60_000, now + (retryAfter ?? 0) * 1000)
        : now + Math.max(1, retryAfter ?? 60) * 1000;
    return { deadline, exhausted };
}

/** One monitor for the installation client in each process. Redis carries snapshots between processes. */
export function createGitHubRateMonitor(installationId: string | undefined, fetchRequest: typeof fetch = (...args) => globalThis.fetch(...args)) {
    const windows = new Map<Resource, Window>();
    const lastPublished = new Map<Resource, number>();
    const pendingPublications = new Map<Resource, NodeJS.Timeout>();
    const counts = new Map<string, number>();
    let logTimer: NodeJS.Timeout | undefined;
    let read: ReadSnapshot | undefined;
    let write: WriteSnapshot | undefined;
    let nextRead = 0;
    let reading: Promise<void> | undefined;

    function update(resource: Resource, incoming: Window, publish = false): void {
        const previous = windows.get(resource);
        const old = previous?.budget;
        const fresh = incoming.budget;
        const budget = fresh && (!old || fresh.resetAt > old.resetAt ||
            (fresh.resetAt === old.resetAt && fresh.remaining <= old.remaining)) ? fresh : old;
        const blockedUntil = Math.max(previous?.blockedUntil ?? 0, incoming.blockedUntil ?? 0);
        const window = { budget, blockedUntil };
        windows.set(resource, window);

        if (publish) publishWindow(resource, blockedUntil > (previous?.blockedUntil ?? 0) || (isLow(budget) && !isLow(old)));
    }

    function publishWindow(resource: Resource, urgent: boolean): void {
        if (!write) return;
        const now = Date.now();
        const delay = SNAPSHOT_INTERVAL_MS - (now - (lastPublished.get(resource) ?? 0));
        const pending = pendingPublications.get(resource);
        if (!urgent && delay > 0) {
            if (!pending) pendingPublications.set(resource, setTimeout(() => publishWindow(resource, true), delay).unref());
            return;
        }
        if (pending) clearTimeout(pending);
        pendingPublications.delete(resource);
        const window = windows.get(resource);
        if (!window) return;
        const expiresAt = Math.max(window.budget?.resetAt ?? 0, window.blockedUntil ?? 0);
        if (expiresAt <= now) return;
        lastPublished.set(resource, now);
        void write(snapshotKey(resource, installationId), JSON.stringify(window))
            .catch(error => logger.debug({ error: (error as Error).message }, 'Could not publish GitHub budget'));
    }

    function refresh(): Promise<void> | undefined {
        if (reading || !read || Date.now() < nextRead) return reading;
        nextRead = Date.now() + 5_000;
        const readSnapshot = read;
        const requests = RESOURCES.map(async resource => {
            const window = parseWindow(await readSnapshot(snapshotKey(resource, installationId)));
            if (window) update(resource, window);
        });
        // Redis diagnostics must leave GitHub usable if Redis is slow or reconnecting.
        let timeout: NodeJS.Timeout;
        const deadline = new Promise<void>(resolve => { timeout = setTimeout(resolve, 100).unref(); });
        reading = Promise.race([Promise.allSettled(requests), deadline]).then(() => {}).finally(() => {
            clearTimeout(timeout);
            reading = undefined;
        });
        return reading;
    }

    function retryAt(resource: Resource, background: boolean): number {
        const window = windows.get(resource);
        const budget = window?.budget;
        const reservedUntil = budget && (budget.remaining === 0 || (background && isLow(budget))) ? budget.resetAt : 0;
        const restBudget = windows.get('core')?.budget;
        const backgroundUntil = background && restBudget && isLow(restBudget) ? restBudget.resetAt : 0;
        return Math.max(windows.get('secondary')?.blockedUntil ?? 0, window?.blockedUntil ?? 0, reservedUntil, backgroundUntil);
    }

    function recordRequest(): void {
        const caller = context.getStore()?.caller ?? 'other';
        counts.set(caller, (counts.get(caller) ?? 0) + 1);
        logTimer ??= setTimeout(() => {
            const budgets = [...windows.values()].flatMap(window =>
                window.budget && window.budget.resetAt > Date.now() ? [window.budget] : []);
            logger.info({ installationId, budgets, requestsByCaller: Object.fromEntries(counts) }, 'GitHub installation API usage');
            counts.clear();
            logTimer = undefined;
        }, LOG_INTERVAL_MS).unref();
    }

    const monitoredFetch: typeof fetch = async (input, init) => {
        // App JWT calls (including token minting) use a different budget.
        if (!new Headers(init?.headers).get('authorization')?.startsWith('token ')) {
            return fetchRequest(input, init);
        }
        recordRequest();
        const response = await fetchRequest(input, init);
        const resource = response.headers.get('x-ratelimit-resource');
        const remaining = headerNumber(response.headers, 'x-ratelimit-remaining');
        const limit = headerNumber(response.headers, 'x-ratelimit-limit');
        const reset = headerNumber(response.headers, 'x-ratelimit-reset');
        if ((resource === 'core' || resource === 'graphql') && remaining !== undefined && limit && reset) {
            update(resource, { budget: { resource, remaining, limit, resetAt: reset * 1000 } }, true);
        }
        return response;
    };

    function attach(octokit: Octokit, usesAppAuth = false): void {
        octokit.hook.wrap('request', async (request, options) => {
            const path = options.url.replace(/^https?:\/\/[^/]+/, '');
            if (usesAppAuth && /^\/app(?:\/|$)/.test(path)) return request(options);
            const resource = /(?:^|\/)graphql$/.test(path) ? 'graphql' : 'core';
            await refresh();
            const blockedUntil = retryAt(resource, context.getStore()?.background ?? false);
            if (blockedUntil > Date.now()) throw new GitHubRateLimitError(blockedUntil, undefined, installationId);
            try {
                const response = await request(options);
                if (resource === 'graphql') {
                    const errors = (response.data as { errors?: Array<{ type?: string; message?: string }> })?.errors;
                    const rateError = errors?.find(error => error.type === 'RATE_LIMITED' || /secondary rate limit/i.test(error.message ?? ''));
                    if (rateError) throw Object.assign(new Error(rateError.message), { status: 429, response });
                }
                return response;
            } catch (error) {
                const deferral = getRateLimitDeferral(error, usesAppAuth);
                if (!deferral) throw error;
                const { deadline, exhausted } = deferral;
                update(exhausted ? resource : 'secondary', { blockedUntil: deadline }, true);
                throw new GitHubRateLimitError(deadline, error, installationId);
            }
        });
    }

    return {
        attach,
        fetch: monitoredFetch,
        retryAt,
        setStorage(readSnapshot: ReadSnapshot, writeSnapshot: WriteSnapshot): void {
            read = readSnapshot;
            write = writeSnapshot;
        },
    };
}

let installationMonitor: ReturnType<typeof createGitHubRateMonitor> | undefined;

export function getInstallationRateMonitor(installationId: string | undefined) {
    return installationMonitor ??= createGitHubRateMonitor(installationId);
}

export function setGitHubRateBudgetStorage(read: ReadSnapshot, write: WriteSnapshot): void {
    installationMonitor?.setStorage(read, write);
}

/** Cached REST/secondary deadline from the installation budget used by the Octokit hook.
 * A GraphQL-only limit must not stop REST issue and comment intake.
 */
export function getGitHubPollingRetryAt(): number {
    return installationMonitor?.retryAt('core', false) ?? 0;
}
