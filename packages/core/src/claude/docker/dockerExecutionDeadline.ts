import { getExecutionAbortError } from './dockerExecutionOwnership.js';

/** One caller budget, including admission; teardown keeps its own bounded budget. */
export interface ExecutionDeadline {
    remaining(): number;
    setAliasWaiting(waiting: boolean): void;
    stop(): void;
}

export function createExecutionDeadline(timeout: number, signal?: AbortSignal, ownershipSignal?: AbortSignal) {
    const signals = [signal, ownershipSignal].filter((signal): signal is AbortSignal => Boolean(signal));
    const ownerSignal = signals.length ? AbortSignal.any(signals) : undefined;
    const initialAbortError = getExecutionAbortError(ownerSignal);
    if (initialAbortError) throw initialAbortError;
    let expiresAt = performance.now() + timeout;
    const timeoutError = new Error(`Command timed out after ${timeout}ms`);
    const controller = new AbortController();
    const executionSignal = AbortSignal.any([...signals, controller.signal]);
    const expire = () => controller.abort(timeoutError);
    let timer = setTimeout(expire, timeout);
    let pausedAt: number | undefined;
    const deadline: ExecutionDeadline = {
        remaining() {
            const error = getExecutionAbortError(executionSignal);
            if (error) throw error;
            const remaining = Math.ceil(expiresAt - (pausedAt ?? performance.now()));
            if (remaining <= 0) throw timeoutError;
            return remaining;
        },
        setAliasWaiting(waiting) {
            // Check every acquire result, even if an overdue timer has not
            // fired yet (e.g. the preceding orphan cleanup ran over budget).
            deadline.remaining();
            if (waiting === (pausedAt !== undefined)) return;
            if (waiting) {
                pausedAt = performance.now();
                clearTimeout(timer);
            } else if (pausedAt !== undefined) {
                expiresAt += performance.now() - pausedAt;
                pausedAt = undefined;
                timer = setTimeout(expire, deadline.remaining());
            }
        },
        stop() { clearTimeout(timer); },
    };
    return { deadline, executionSignal, timeoutError };
}
