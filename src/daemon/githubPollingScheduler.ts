const MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface PollingSchedulerDeps {
    poll: (signal: AbortSignal) => Promise<void>;
    intervalMs: number;
    onError: (error: unknown) => void;
    rateLimitRetryAt: () => number;
    now?: () => number;
    scheduleTimeout?: typeof setTimeout;
    cancelTimeout?: typeof clearTimeout;
}

export function createGitHubPollingScheduler({
    poll, intervalMs, onError, rateLimitRetryAt, now = Date.now,
    scheduleTimeout = setTimeout, cancelTimeout = clearTimeout,
}: PollingSchedulerDeps) {
    // Invalid env input would otherwise give setTimeout a 1 ms cadence.
    const interval = Number.isFinite(intervalMs) && intervalMs > 0 && intervalMs <= MAX_TIMEOUT_MS ? intervalMs : 60_000;
    let active = false;
    let stopped = false;
    let pending = false;
    let timer: NodeJS.Timeout | undefined;
    let inFlight: Promise<void> | undefined;
    const shutdown = new AbortController();

    function clearTimer(): void {
        if (timer !== undefined) cancelTimeout(timer);
        timer = undefined;
    }

    function arm(delay: number): void {
        timer = scheduleTimeout(() => {
            timer = undefined;
            run();
        }, Math.min(delay, MAX_TIMEOUT_MS));
    }

    function run(): void {
        if (!active || stopped || inFlight) return;
        clearTimer();
        const delay = rateLimitRetryAt() - now();
        if (delay > 0) {
            arm(delay);
            return;
        }
        pending = false;
        inFlight = Promise.resolve().then(() => {
            if (!stopped) return poll(shutdown.signal);
        }).catch(onError).finally(() => {
            inFlight = undefined;
            if (stopped) return;
            if (pending) run();
            else arm(Math.max(interval, rateLimitRetryAt() - now()));
        });
    }

    return {
        start(): void {
            if (active || stopped) return;
            active = true;
            run();
        },
        requestPoll(): void {
            // The initial poll covers reloads completed before start().
            if (!active || stopped) return;
            pending = true;
            run();
        },
        async stop(timeoutMs: number): Promise<boolean> {
            stopped = true;
            shutdown.abort();
            clearTimer();
            if (!inFlight) return true;
            let deadline: NodeJS.Timeout | undefined;
            try {
                const expired = new Promise<false>(resolve => {
                    deadline = scheduleTimeout(() => resolve(false), timeoutMs);
                });
                return await Promise.race([inFlight.then(() => true), expired]);
            } finally {
                if (deadline !== undefined) cancelTimeout(deadline);
            }
        },
    };
}
