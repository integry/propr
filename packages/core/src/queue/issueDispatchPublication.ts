import type { Knex } from 'knex';
import logger from '../utils/logger.js';
import { readIssueDispatchMode } from './issueDispatchCutover.js';
import { deliverIssueDispatches } from './issueDispatchDelivery.js';
import { issueDispatchLedger } from './issueDispatchLedger.js';

type Ledger = ReturnType<typeof issueDispatchLedger>;
type DeliveryQueue = Parameters<typeof deliverIssueDispatches>[1];
type PublicationRequest = { ledger: Ledger; dispatchId: string };
const MAX_QUEUED_KICKS = 256;

/** A kick is only a latency optimization. SQLite remains the outbox, including
 * if this process exits, Redis hangs, or the number of kicks exceeds the buffer.
 * Limit advisory producers to one background flight and keep sweeps separate. */
export function createIssueDispatchPublisher(
    getQueue: () => Promise<DeliveryQueue>, warn: (error: unknown) => void,
) {
    let opening: Promise<DeliveryQueue> | null = null;
    const queueForDelivery = () => opening ??= getQueue().finally(() => { opening = null; });
    // Defer opening Redis until there is an exact pending row to deliver.
    const queue: DeliveryQueue = {
        add: async (...args) => (await queueForDelivery()).add(...args),
        getJob: async id => (await queueForDelivery()).getJob(id),
    };
    const pending = new Map<string, PublicationRequest>();
    let running = false;
    let sweepInProgress: Promise<void> | null = null;
    async function publish({ ledger, dispatchId }: PublicationRequest) {
        try {
            await deliverIssueDispatches(ledger, queue, { dispatchId });
        } catch (error) {
            warn(error);
        }
    }
    function drain() {
        if (running) return;
        running = true;
        void (async () => {
            for (const [dispatchId, request] of pending) {
                pending.delete(dispatchId);
                await publish(request);
            }
        })().finally(() => { running = false; if (pending.size) drain(); });
    }
    return {
        kick(ledger: Ledger, dispatchId: string) {
            if (pending.size >= MAX_QUEUED_KICKS) return;
            pending.set(dispatchId, { ledger, dispatchId });
            drain();
        },
        sweep(ledger: Ledger) {
            sweepInProgress ??= deliverIssueDispatches(ledger, queue, { includePublished: true })
                .catch(warn).finally(() => { sweepInProgress = null; });
            return sweepInProgress;
        },
    };
}

let publisher: ReturnType<typeof createIssueDispatchPublisher> | null = null;
let installed = 0;
let sweepInstallations = 0;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Called outside the SQLite commit. A transport outage cannot turn a committed
 * acceptance, matrix expansion or successor into a reported failure. */
export function kickIssueDispatchPublication(ledger: Ledger, dispatchId: string): void {
    publisher?.kick(ledger, dispatchId);
}

function publicationWarning(error: unknown): void {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Issue dispatch publication will retry from SQLite');
}

/** Install opportunistic publishing in producer processes. The worker's optional timer
 * is independent of task recovery, GitHub, followups and epic reconciliation. */
export function installIssueDispatchPublication({ sweepDatabase, intervalMs = 5_000 }: {
    sweepDatabase?: Knex; intervalMs?: number;
} = {}): () => void {
    const current = publisher ??= createIssueDispatchPublisher(async () => {
        const { getIssueQueue } = await import('./taskQueue.js');
        return await getIssueQueue() as unknown as DeliveryQueue;
    }, publicationWarning);
    installed++;
    if (sweepDatabase && ++sweepInstallations === 1) {
        sweepTimer = scheduleIssueDispatchPublicationSweep(current, sweepDatabase, intervalMs);
    }
    let stopped = false;
    return () => {
        if (stopped) return;
        stopped = true;
        if (sweepDatabase && --sweepInstallations === 0) {
            if (sweepTimer) clearInterval(sweepTimer);
            sweepTimer = null;
        }
        if (--installed === 0) publisher = null;
    };
}

export function scheduleIssueDispatchPublicationSweep(current: ReturnType<typeof createIssueDispatchPublisher>, database: Knex, intervalMs: number) {
    const ledger = issueDispatchLedger(database);
    let active = false;
    const run = async () => {
        if (active) return;
        active = true;
        try {
            if (await readIssueDispatchMode(database) === 'durable') await current.sweep(ledger);
        } catch (error) {
            publicationWarning(error);
        } finally {
            active = false;
        }
    };
    const timer = setInterval(() => { void run(); }, intervalMs);
    timer.unref();
    void run();
    return timer;
}
