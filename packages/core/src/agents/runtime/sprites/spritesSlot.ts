import type { NetworkPolicy, Sprite } from '@fly/sprites';
import { setTimeout as delay } from 'node:timers/promises';
import { packageServersDigest, type RemotePackageInstall } from '../../../extensions/remotePackageServers.js';
import { calculateDelay } from '../../../utils/retryHandler.js';
import { agentRuntimePackagesDigest } from '../agentRuntimePackageProfile.js';
import { startupStep } from '../startupStep.js';
import type { SpriteVersion } from './spritesVersion.js';
import type { SpriteInventory } from './spritesInventory.js';

export type SpriteQueueObserver = (() => void) | { onWaiting(message: string, reason: 'capacity' | 'recovery'): void };

function createSpriteQueueWait(observer?: SpriteQueueObserver) {
    const started = Date.now();
    let attempt = 0;
    let lastWait: 'capacity' | 'recovery' | undefined;
    return {
        wait(reason: 'capacity' | 'recovery', deadline: number, signal: AbortSignal) {
            if (lastWait !== reason) {
                lastWait = reason;
                if (typeof observer !== 'function') {
                    const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
                    observer?.onWaiting(reason === 'recovery' ? `Waiting for Sprite capacity (up to ${seconds} s)…` : 'Waiting for a Sprite', reason);
                } else if (reason === 'capacity') observer();
            }
            const backoff = calculateDelay(attempt++, { baseDelay: 1000, maxDelay: 5000, exponentialBase: 2, jitter: true });
            return delay(Math.max(0, Math.min(backoff, deadline - performance.now())), undefined, { signal });
        },
        elapsedMs: () => attempt ? Date.now() - started : 0,
    };
}

/** A pooled Sprite: its clean checkpoint, what that checkpoint has installed, and the run-time state of a checkout. */
export type Slot = { readonly version: SpriteVersion; sprite: Sprite; lease?: AbortSignal; checkpoint: string; provisioningMs: number; restoreMs: number;
    /** Digest of the runtime packages baked into the checkpoint; a slot whose digest is no longer current is retired. */
    packagesDigest: string;
    /** Time the runtime package install took while provisioning this slot; absent on recycled slots and without packages. */
    packageInstallMs?: number;
    /** Digest of the package MCP servers in the clean checkpoint; only a run needing exactly these servers uses the Sprite. */
    packageServersDigest: string;
    /** Those servers, so a replacement for this Sprite is provisioned with the same set. */
    packages?: RemotePackageInstall;
    /** Time installing those servers took while provisioning this slot; absent on recycled slots and without servers. */
    packageServerInstallMs?: number;
    restricted?: { policy: NetworkPolicy; run: string; recordDiagnostic: (message: string) => void } };

/** The package fields of a newly provisioned slot: digests of what its checkpoint has installed, and the install times. */
export function provisionedPackages(packages: readonly string[], packageInstallMs: number | undefined,
    servers: RemotePackageInstall | undefined, packageServerInstallMs: number | undefined) {
    return { packagesDigest: agentRuntimePackagesDigest(packages), ...(packageInstallMs !== undefined && { packageInstallMs }),
        packageServersDigest: packageServersDigest(servers?.servers), ...(servers?.servers.length ? { packages: servers } : {}),
        ...(packageServerInstallMs !== undefined && { packageServerInstallMs }) };
}

/**
 * The warm-pool key: a Sprite is reused only by a run whose version, runtime package list and package MCP
 * server set both match what its checkpoint has installed.
 */
export const spritePoolKey = (version: SpriteVersion, packagesDigest: string, serversDigest: string) => version + '/' + packagesDigest + '/' + serversDigest;
export const slotPoolKey = (slot: Pick<Slot, 'version' | 'packagesDigest' | 'packageServersDigest'>) => spritePoolKey(slot.version, slot.packagesDigest, slot.packageServersDigest);

/** The requested Sprite slot stayed unavailable for the whole queue wait. */
export class SpritePoolCapacityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SpritePoolCapacityError';
    }
}

/** How long `acquire` queues at the cap: `PROPR_SPRITES_QUEUE_TIMEOUT` minutes, or a caller's shorter wait (an interactive login). */
function queueWindow(minutes: number, maxQueueMs?: number) {
    return maxQueueMs === undefined ? { ms: minutes * 60_000, label: `${minutes}m` } : { ms: maxQueueMs, label: `${Math.round(maxQueueMs / 1000)}s` };
}

export function createSpriteQueue(inventory: SpriteInventory | undefined, signal: AbortSignal, observer?: SpriteQueueObserver, maxQueueMs?: number) {
    const window = queueWindow(inventory?.queueMinutes ?? 10, maxQueueMs);
    let deadline = performance.now() + window.ms;
    let recoveryDeadline: number | undefined;
    const waiting = createSpriteQueueWait(observer);
    const capacityError = () => new SpritePoolCapacityError(`No Sprite available after waiting ${window.label} for capacity`);
    const recoveryError = () => new Error('Sprite capacity is still recovering from a Redis reset. Try again shortly.');

    const tryReserve = async (name: string, recovering = false) => {
        if (!inventory) return true;
        const reserving = inventory.reserve(name);
        const remainingMs = Math.max(0, Math.ceil(deadline - performance.now()));
        const admissionSignal = AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]);
        try { return await startupStep(admissionSignal, () => reserving); }
        catch (error) {
            if (!admissionSignal.aborted) throw error;
            void reserving.then(ok => ok === true ? inventory.finish(name, 'gone') : undefined).catch(() => {});
            signal.throwIfAborted();
            throw recovering ? recoveryError() : capacityError();
        }
    };

    return {
        async reserve(name: string) {
            let reserved = await tryReserve(name);
            if (typeof reserved === 'object') {
                const started = performance.now();
                // Pause the capacity budget during recovery and use its remaining time for the final reservation check.
                // Keep the first fence as the bound even if Redis reports a new deadline while we wait.
                recoveryDeadline ??= started + Math.max(0, reserved.retryAt - Date.now());
                const budget = Math.max(0, recoveryDeadline - started);
                deadline += budget;
                do {
                    await waiting.wait('recovery', recoveryDeadline, signal);
                    const checkingAt = performance.now();
                    reserved = await tryReserve(name, true);
                    if (typeof reserved === 'object' && checkingAt >= recoveryDeadline) throw recoveryError();
                } while (typeof reserved === 'object');
                deadline -= Math.max(0, budget - (performance.now() - started));
            }
            return reserved;
        },
        checkDeadline() {
            if (performance.now() >= deadline) throw capacityError();
        },
        waitForCapacity: () => waiting.wait('capacity', deadline, signal),
        elapsedMs: waiting.elapsedMs,
    };
}
