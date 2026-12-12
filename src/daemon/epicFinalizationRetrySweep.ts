import { logger, sweepEpicFinalizationRetries } from '@propr/core';
import { scheduleEpicMergeProgressRetrySweep } from './epicMergeProgressRetrySweep.js';
import type { DaemonWorkProducers } from './workProducers.js';

export const EPIC_FINALIZATION_RETRY_INTERVAL_MS = 60_000;

/**
 * Records epic finalizations whose journal event or notification could not be written when the
 * epic PR's Ultrafix loop ended or its merge handoff settled. Nothing else revisits a finalization
 * once its loop end or closing webhook was handled, so the obligation is driven from here.
 */
export function scheduleEpicFinalizationRetrySweep(
    intervalMs: number = EPIC_FINALIZATION_RETRY_INTERVAL_MS,
    sweep: () => Promise<unknown> = () => sweepEpicFinalizationRetries(),
): () => Promise<void> {
    let running: Promise<void> | null = null;
    const run = (): void => {
        if (running) return;
        running = (async () => {
            try {
                await sweep();
            } catch (error) {
                logger.warn({ error: (error as Error).message }, 'Epic finalization retry sweep failed');
            }
        })().finally(() => { running = null; });
    };
    const interval = setInterval(run, intervalMs);
    interval.unref?.();
    // The stop clears the timer and waits for a run in progress.
    return async () => {
        clearInterval(interval);
        await running;
    };
}

/** Registers the daemon's epic retry sweeps: merge progress updates and finalization writes. */
export function addEpicRetrySweeps(producers: Pick<DaemonWorkProducers, 'add'>): void {
    producers.add('epic merge progress retry sweep', () => scheduleEpicMergeProgressRetrySweep());
    producers.add('epic finalization retry sweep', () => scheduleEpicFinalizationRetrySweep());
}
