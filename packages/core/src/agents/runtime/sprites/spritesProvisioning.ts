import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { type SpriteInventory, spriteGone } from './spritesInventory.js';
import logger from '../../../utils/logger.js';
import type { Sprite, SpritesClient } from '@fly/sprites';
import { readSpritesCliPins, spriteSetupUploads, type SpritesCliPins } from './spritesCliPins.js';
import { sameSpriteNetworkPolicy, OPEN_SPRITE_NETWORK_POLICY } from './spritesNetwork.js';
import { installSpritePackageServers } from './spritesPackageServers.js';
import { createSpriteQueue, provisionedPackages, slotPoolKey, SpritePoolCapacityError, spritePoolKey,
    type Slot, type SpriteQueueObserver } from './spritesSlot.js';
import { packageServersDigest, type RemotePackageInstall } from '../../../extensions/remotePackageServers.js';
import { startupStep } from '../startupStep.js';
import { checkAgentRuntimePackagesBeforeInstall } from '../agentRuntimePackageIndex.js';
import { installSpriteRuntimePackages, type SpritePackageSource } from './spritesPackageBase.js';
import { agentRuntimePackagesDigest } from '../agentRuntimePackageProfile.js';
import { createCleanCheckpoint, restoreCleanCheckpoint } from './spritesCheckpoint.js';
import { privateDirectoryV2, refuseSprites2, stopV2, verifySprites2 } from './spritesV2.js';
import { loadSpriteVersion, type SpriteVersion } from './spritesVersion.js';
import { reportSpriteSetupOutput } from './spritesSetupOutput.js';

export { startupStep, SpritePoolCapacityError, readSpritesCliPins, type Slot, type SpritesCliPins };

export type SpriteClient = Pick<SpritesClient, 'createSprite' | 'deleteSprite'> & Partial<Pick<SpritesClient, 'listAllSprites' | 'getSprite'>> & {
    /** For embedded clients without an instance database. */
    loadVersion?: () => Promise<SpriteVersion>;
};

class SpriteCreateCapacityError extends Error {}

function isSpriteCreateCapacityError(error: unknown) {
    const response = error as { statusCode?: number; errorCode?: string; message?: string };
    return response?.statusCode !== undefined && response.statusCode >= 400 && response.statusCode < 500
        && (response.errorCode === 'concurrent_sprite_limit_exceeded' || response.errorCode === 'org_limit_exceeded'
            || /max[ _-]sprites|sprite (?:capacity|limit) (?:reached|exceeded)/i.test(
                [response.errorCode, response.message].join(' ')));
}

export class SpritePool {
    private idle: Slot[] = [];
    private readonly shutdown = new AbortController();
    private readonly pending = new Set<Promise<Slot>>();
    private readonly releases = new Set<Promise<void>>();
    /**
     * Background replacements, each for the package server set of the Sprite it replaces and the
     * runtime package list current when it started, with their pool key.
     */
    private readonly replacements = new Set<{ work: Promise<Slot>; version: SpriteVersion; packagesDigest: string; key: string }>();
    private get closed() { return this.shutdown.signal.aborted; }
    constructor(private readonly client: SpriteClient, private readonly inventory?: SpriteInventory,
        private readonly loadPackages: SpritePackageSource = async () => [], private readonly loadVersion = client.loadVersion ?? loadSpriteVersion) {
        inventory?.start(async () => {
            // Another worker is waiting at the cap: yield the least recently used idle Sprite.
            const idle = this.idle.shift();
            if (idle) await this.discard(idle.sprite);
        });
    }

    listTaskSprites() { return this.inventory?.listTaskSprites(); }

    private async provision(signal: AbortSignal, { name, version }: { name: string; version: SpriteVersion },
        packages: readonly string[], servers: RemotePackageInstall | undefined): Promise<Slot> {
        // Never discover or adopt a machine by name. Another worker, including an earlier
        // incarnation of this worker, can still have a live run on one it created.
        // A worker rollout provisions fresh checkpoints with the updated setup script.
        // Provisioning time (setup, package installs, checkpoint) is under the reservation's lease,
        // which the inventory renews every few seconds; only the create request has its own window.
        const started = Date.now();
        try {
            signal.throwIfAborted();
            this.inventory?.checkCreate(name);
        } catch (error) {
            await this.inventory?.finish(name, 'gone');
            throw error;
        }
        const creating = (async () => {
            const created = await this.client.createSprite(name);
            if (this.inventory && created.name !== name) throw new Error('Provider returned an unexpected Sprite name');
            return created;
        })();
        const sprite = await startupStep(signal, () => creating).catch(async error => {
            if (signal.aborted) void creating.then(late => this.discard(late), () => this.inventory?.stopRenewing(name)).catch(() => {});
            else if (isSpriteCreateCapacityError(error)) {
                await this.inventory?.finish(name, 'gone'); // The provider rejected creation.
                throw new SpriteCreateCapacityError('The Sprites provider is at capacity', { cause: error });
            } else this.inventory?.stopRenewing(name);
            throw error;
        });
        logger.info({ sprite: sprite.name }, 'Worker created Sprite');
        try {
            const step = <T>(operation: () => Promise<T>) => startupStep(signal, operation);
            await step(() => version === 2 ? verifySprites2(sprite, signal) : refuseSprites2(sprite, signal));
            const fs = sprite.filesystem();
            const dir = '/var/tmp/propr-setup';
            await step(() => version === 2 ? privateDirectoryV2(sprite, dir, signal) : fs.mkdir(dir, { mode: 0o700 }));
            for (const [file, source] of spriteSetupUploads()) {
                await step(() => fs.writeFile(dir + '/' + file, readFileSync(source)));
            }
            const pins = Object.entries(readSpritesCliPins()).map(([name, value]) => `${name}=${value}`);
            const { stderr } = await step(() => sprite.execFile('sudo', ['-n', 'env', ...pins, '/bin/bash', dir + '/sprites-agent-setup.sh', dir],
                { signal, timeout: 20 * 60_000 }));
            reportSpriteSetupOutput(sprite.name, stderr.toString());
            // Instance runtime packages go into the clean checkpoint, so every run on this Sprite has them.
            const packageInstallMs = await installSpriteRuntimePackages(this.loadPackages, sprite, packages, signal);
            // Package MCP servers go into the clean checkpoint too, after the runtime packages they may need.
            const packageServerInstallMs = await installSpritePackageServers({ sprite, dir, install: servers, step, signal });
            if (version === 2) await step(() => sprite.execFile('sudo', ['-n', 'rm', '-r', '--', dir], { cwd: '/', signal, timeout: 30_000 }));
            else await step(() => fs.rm(dir, { recursive: true }));
            const checkpoint = await createCleanCheckpoint(sprite, version, signal);
            const restoring = Date.now();
            await restoreCleanCheckpoint(sprite, version, checkpoint, signal);
            return { sprite, version, lease: this.inventory?.signal(name), checkpoint, ...provisionedPackages(packages, packageInstallMs, servers, packageServerInstallMs),
                provisioningMs: restoring - started, restoreMs: Date.now() - restoring };
        } catch (cause) {
            const stderr = cause instanceof Error && 'stderr' in cause ? String(cause.stderr).slice(-4096).trim() : '';
            const detail = stderr || (cause instanceof Error ? cause.message : String(cause));
            const failure = new Error(`Failed to provision the clean Sprite checkpoint: ${detail}`, { cause });
            // Decide before the discard: deleting the Sprite releases its lease, which is part of
            // `signal`, so checking afterwards would report every failure as "Sprite lease expired".
            const cancelled = signal.aborted ? signal.reason : undefined;
            await this.discard(sprite).catch(cleanupError => {
                throw new AggregateError([failure, cleanupError], `${failure.message} (also failed to delete Sprite ${sprite.name}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)})`);
            });
            if (cancelled !== undefined) throw cancelled;
            throw failure;
        }
    }

    async discard(sprite: Sprite): Promise<void> {
        try {
            const timeout = AbortSignal.timeout(60_000);
            await startupStep(timeout, async () => {
                if (this.inventory) await this.inventory.deleteOwned(sprite.name, timeout);
                else await this.client.deleteSprite(sprite.name);
            });
        } catch (error) {
            if (this.inventory || !spriteGone(error)) {
                await this.inventory?.finish(sprite.name, 'abandon');
                logger.error({ sprite: sprite.name, err: error }, 'Could not delete Sprite');
                throw error;
            }
        }
        await this.inventory?.finish(sprite.name, 'gone');
    }

    /** A failed shared deletion abandons the lease. Leave deletion to the inventory
     * sweeper: a stale owner may only check the exact name, never retry a delete. */
    async recheckLoginRemoval(sprite: Sprite): Promise<void> {
        if (!this.inventory) return this.discard(sprite);
        if (!this.client.getSprite) throw new Error('Cannot confirm login Sprite removal');
        const gone = await startupStep(AbortSignal.timeout(30_000), () => this.client.getSprite!(sprite.name)).then(() => false, spriteGone);
        if (!gone) throw new Error('The previous login Sprite is still being removed');
    }

    // Package checks and reservation (including Redis recovery) can outlast a Settings change.
    // Until create is dispatched, a failed read or cancellation leaves no machine to delete.
    private async reservedVersion(name: string, signal: AbortSignal) {
        try {
            const lease = this.inventory?.signal(name);
            return await startupStep(lease ? AbortSignal.any([signal, lease]) : signal, this.loadVersion);
        } catch (error) {
            await this.inventory?.finish(name, 'gone');
            throw error;
        }
    }

    private provisionForPool(name: string, version: SpriteVersion, packages: readonly string[], servers: RemotePackageInstall | undefined) {
        const lease = this.inventory?.signal(name);
        // Agent setup (20m), runtime packages (15m) and package MCP servers (10m + npm bounds), with headroom.
        const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(47 * 60_000), ...(lease ? [lease] : [])]);
        const work = this.provision(signal, { name, version }, packages, servers);
        this.pending.add(work);
        void work.finally(() => this.pending.delete(work)).catch(() => {});
        return work;
    }

    private async transition(slot: Slot, phase: 'idle' | 'inUse') {
        if (slot.lease?.aborted) return false;
        try { return !this.inventory || await this.inventory.phase(slot.sprite.name, phase); }
        catch (error) {
            await this.discard(slot.sprite);
            throw error;
        }
    }

    private async recycleClean(slot: Slot) {
        if (this.closed) await this.discard(slot.sprite);
        else if (await this.transition(slot, 'idle')) {
            if (this.closed) await this.discard(slot.sprite);
            else this.idle.push(slot);
        } else if (!slot.lease?.aborted) await this.discard(slot.sprite);
    }

    private async checkOut(slot: Slot) {
        if (await this.transition(slot, 'inUse') && !slot.lease?.aborted) return true;
        if (slot.lease?.aborted) await this.inventory?.finish(slot.sprite.name, 'abandon');
        else await this.discard(slot.sprite);
        return false;
    }

    /** The most recently used idle Sprite with this pool key (runtime packages and package MCP servers). */
    private takeIdle(key: string) {
        const index = this.idle.findLastIndex(slot => slotPoolKey(slot) === key);
        return index < 0 ? undefined : this.idle.splice(index, 1)[0];
    }

    /**
     * At the cap, make room by deleting the least recently used idle Sprite with
     * another pool key. Sprites for other package server sets are otherwise kept
     * warm for the runs that need them.
     */
    private async evictForCap(key: string) {
        const index = this.idle.findIndex(slot => slotPoolKey(slot) !== key);
        if (index < 0) return false;
        const [slot] = this.idle.splice(index, 1);
        logger.info({ sprite: slot.sprite.name, packagesDigest: slot.packagesDigest, packageServersDigest: slot.packageServersDigest, wanted: key },
            'Sprite pool at its cap; deleting the least recently used idle Sprite built for other packages');
        await this.discardStale(slot);
        return true;
    }

    /**
     * A clean Sprite whose checkpoint matches the run's runtime packages and package MCP servers.
     * A plain callback signals capacity waits. An observer receives a message for each kind of wait.
     */
    async acquire(signal: AbortSignal, observer?: SpriteQueueObserver, servers?: RemotePackageInstall,
        { maxQueueMs, login = false }: { maxQueueMs?: number; login?: boolean } = {}): Promise<Slot & { queueMs: number }> {
        signal.throwIfAborted();
        if (this.closed) throw new Error('Sprite pool is closed');
        const serversDigest = packageServersDigest(servers?.servers);
        signal = AbortSignal.any([signal, this.shutdown.signal]);
        const queue = createSpriteQueue(this.inventory, signal, observer, maxQueueMs);

        // Read once per run: a package change retires warm Sprites instead of reusing them.
        const packages = await startupStep(signal, () => this.loadPackages());
        const packagesDigest = agentRuntimePackagesDigest(packages);
        const tryProvision = async (version: SpriteVersion, key: string) => {
            // Only a new Sprite installs anything; warm and recycled ones keep their checkpoint's packages.
            // Checked before the reservation, so a slow index download never eats into its create window.
            await startupStep(signal, () => checkAgentRuntimePackagesBeforeInstall(this.loadPackages, packages, signal));
            const name = (this.inventory?.prefix ?? 'propr-') + (login ? 'aux-' : '') + randomUUID();
            if (!await queue.reserve(name)) {
                if (login || !await this.evictForCap(key)) await queue.waitForCapacity();
                return;
            }
            const queueMs = queue.elapsedMs();
            const current = await this.reservedVersion(name, signal);
            if (signal.aborted || current !== version) {
                await this.inventory?.finish(name, 'gone'); // No create request was sent.
                signal.throwIfAborted();
                return; // Retry with a fresh pool key, including any matching warm Sprite.
            }
            try {
                return { slot: await this.claim(this.provisionForPool(name, version, packages, servers), signal), queueMs };
            } catch (error) {
                if (!login || !(error instanceof SpriteCreateCapacityError)) throw error;
                await queue.waitForCapacity();
            }
        };

        for (;;) {
            signal.throwIfAborted();
            queue.checkDeadline();
            // Re-read after each capacity wait. From admission through result retention and
            // reset, the slot owns its protocol even if an administrator switches versions.
            const version = await startupStep(signal, this.loadVersion);
            const key = spritePoolKey(version, packagesDigest, serversDigest);
            if (!login) this.retireStaleIdle(version, packagesDigest);
            // Only a Sprite built for exactly these runtime packages and package servers is reused.
            let slot = login ? undefined : this.takeIdle(key);
            let queueMs = queue.elapsedMs();
            const replacement = slot || login ? undefined : this.takeReplacement(version, packagesDigest, key);
            if (replacement) {
                // A failed speculative replacement gets a fresh provisioning attempt unless cancelled.
                try { slot = await this.claim(replacement, signal); }
                catch { signal.throwIfAborted(); }
            }
            if (!slot) {
                const provisioned = await tryProvision(version, key);
                if (!provisioned) continue;
                ({ slot, queueMs } = provisioned);
            }
            if (slotPoolKey(slot) !== key) {
                // Not expected (stale idle and replacement Sprites are skipped above); never fail the run over it.
                await this.discardStale(slot);
                continue;
            }
            if (!await this.checkOut(slot)) continue;
            if (signal.aborted) {
                if (login) await this.discard(slot.sprite);
                else await this.recycleClean(slot);
                signal.throwIfAborted();
            }
            return { ...slot, queueMs };
        }
    }

    /**
     * The oldest background replacement with this pool key.
     * Replacements started with another runtime package list are dropped without waiting for them, and
     * deleted once they finish, best effort; those for another server set stay for the runs that need them.
     */
    private takeReplacement(version: SpriteVersion, packagesDigest: string, key: string): Promise<Slot> | undefined {
        for (const entry of this.replacements) {
            if (entry.version === version && entry.packagesDigest === packagesDigest) continue;
            this.replacements.delete(entry);
            logger.info({ packagesDigest: entry.packagesDigest }, 'Sprite version or runtime packages changed; dropping a replacement Sprite provisioned with the old list');
            void entry.work.then(slot => this.discardStale(slot), () => {});
        }
        const match = [...this.replacements].find(entry => entry.key === key);
        if (match) this.replacements.delete(match);
        return match?.work;
    }

    /** Deletes a Sprite provisioned with another package list; a failed delete is logged, not the run's failure. */
    private async discardStale(slot: Slot) {
        await this.discard(slot.sprite).catch(() => logger.warn({ sprite: slot.sprite.name }, 'Could not retire a Sprite with a different pool key'));
    }

    /** Takes idle Sprites with another package set out of the pool (never handed to a run) and deletes them in the background. */
    private retireStaleIdle(version: SpriteVersion, packagesDigest: string) {
        const stale = this.idle.filter(slot => slot.version !== version || slot.packagesDigest !== packagesDigest);
        if (stale.length === 0) return;
        this.idle = this.idle.filter(slot => slot.version === version && slot.packagesDigest === packagesDigest);
        logger.info({ sprites: stale.map(slot => slot.sprite.name) }, 'Sprite version or runtime packages changed; retiring warm Sprites');
        for (const slot of stale) this.trackRelease(this.discardStale(slot));
    }

    private async claim(work: Promise<Slot>, signal: AbortSignal) {
        try { return await startupStep(signal, () => work); }
        catch (error) {
            if (signal.aborted) void work.then(slot => this.recycleClean(slot)).catch(() => {});
            throw error;
        }
    }

    async close(): Promise<void> {
        this.shutdown.abort();
        await Promise.allSettled([...this.pending, ...this.releases, ...this.idle.splice(0).map(slot => this.discard(slot.sprite))]);
        await this.inventory?.close();
    }

    /** Provision a replacement with the package servers of the Sprite it replaces and the current runtime packages. */
    private async replaceInBackground(servers: RemotePackageInstall | undefined) {
        let version: SpriteVersion;
        let packages: readonly string[];
        try {
            packages = await this.loadPackages();
            await checkAgentRuntimePackagesBeforeInstall(this.loadPackages, packages, this.shutdown.signal);
        } catch (error) {
            // Nothing was reserved or created; the next run provisions its own Sprite.
            if (!this.closed) logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Could not read or verify agent runtime packages for a replacement Sprite');
            return;
        }
        if (this.closed) return;
        const name = (this.inventory?.prefix ?? 'propr-') + randomUUID();
        if (this.inventory && await this.inventory.reserve(name, true) !== true) return;
        // A speculative replacement has no requested pool key until it is admitted.
        try { version = await this.reservedVersion(name, this.shutdown.signal); }
        catch {
            if (!this.closed) logger.warn('Could not read the Sprites version for a replacement Sprite');
            return;
        }
        if (this.closed) {
            await this.inventory?.finish(name, 'gone');
            return;
        }
        const work = this.provisionForPool(name, version, packages, servers);
        const packagesDigest = agentRuntimePackagesDigest(packages);
        const entry = { work, version, packagesDigest, key: spritePoolKey(version, packagesDigest, packageServersDigest(servers?.servers)) };
        this.replacements.add(entry);
        void work.then(slot => this.replacements.delete(entry) ? this.recycleClean(slot) : undefined, () => {
            if (this.replacements.delete(entry) && !this.closed) logger.warn('Failed to replace discarded Sprite');
        }).catch(() => {});
    }

    releaseInBackground(slot: Slot): void {
        this.trackRelease(this.release(slot).catch(() => logger.warn({ sprite: slot.sprite.name }, 'Failed to release unused Sprite')));
    }

    private trackRelease(release: Promise<void>) {
        this.releases.add(release);
        void release.then(() => this.releases.delete(release));
    }

    private async replace(slot: Slot, step: string, error: unknown): Promise<void> {
        logger.warn({ sprite: slot.sprite.name, run: slot.restricted?.run, step, error: error instanceof Error ? error.message : String(error) },
            'Sprite release failed, discarding Sprite');
        await this.discard(slot.sprite);
        if (!this.closed) await this.replaceInBackground(slot.packages);
    }

    async release(slot: Slot, commit?: () => Promise<void>): Promise<void> {
        slot.lease?.throwIfAborted();
        const { sprite, restricted } = slot;
        if (restricted) {
            try {
                const policy = await startupStep(AbortSignal.timeout(60_000), () => sprite.getNetworkPolicy());
                if (!sameSpriteNetworkPolicy(policy, restricted.policy, slot.version)) {
                    const message = `Network policy mismatch at release for run ${restricted.run} on Sprite ${sprite.name}`;
                    restricted.recordDiagnostic(message);
                    throw new Error(message);
                }
            } catch (error) {
                return this.replace(slot, 'check applied network policy', error);
            }
        }
        try {
            slot.lease?.throwIfAborted();
            await commit?.();
        } finally {
            await this.reset(slot);
        }
    }

    private async reset(slot: Slot): Promise<void> {
        const { sprite, version, checkpoint, restricted } = slot;
        if (this.closed) return this.discard(sprite);
        let signal = AbortSignal.any([this.shutdown.signal, ...(slot.lease ? [slot.lease] : [])]);
        let step = 'restart';
        let restoreMs: number;
        try {
            // Stop descendants that outlived the launcher, including detached processes.
            await restart(sprite, signal, version);
            signal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
            // Only Sprites 1 has a separate /tmp disk outside the checkpoint.
            if (version === 1) {
                step = 'wipe /tmp';
                await startupStep(signal, () => sprite.execFile('sudo', ['-n', 'find', '/tmp', '-xdev', '-mindepth', '1', '-delete'], { cwd: '/', signal, timeout: 60_000 }));
            }
            step = 'restore checkpoint';
            const restoring = Date.now();
            await restoreCleanCheckpoint(sprite, version, checkpoint, signal);
            restoreMs = Date.now() - restoring;
            if (restricted) {
                step = 'clear network policy';
                await startupStep(signal, () => sprite.updateNetworkPolicy(OPEN_SPRITE_NETWORK_POLICY));
                step = 'verify cleared network policy';
                const policy = await startupStep(signal, () => sprite.getNetworkPolicy());
                if (!sameSpriteNetworkPolicy(policy, OPEN_SPRITE_NETWORK_POLICY, version)) {
                    throw new Error('Sprite did not verify the cleared network policy');
                }
            }
        } catch (error) {
            return this.replace(slot, step, error);
        }
        await this.recycleClean({ sprite, version, lease: slot.lease, checkpoint, packagesDigest: slot.packagesDigest,
            packageServersDigest: slot.packageServersDigest, ...(slot.packages && { packages: slot.packages }), provisioningMs: 0, restoreMs });
    }
}

async function restart(sprite: Sprite, signal: AbortSignal, version: 1 | 2) {
    const probe = async (file: string, parent: AbortSignal) => {
        const attempt = AbortSignal.any([parent, AbortSignal.timeout(5000)]);
        const result = await startupStep(attempt, () => sprite.execFile('cat', [file], { cwd: '/', signal: attempt, timeout: 5000 }));
        if (result.exitCode !== 0) throw new Error('Sprite restart probe failed');
        return result.stdout.toString().trim();
    };
    const bootFile = '/proc/sys/kernel/random/boot_id';
    const id = await probe(bootFile, signal).catch(() => '');
    const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    const useBootId = validId.test(id);
    const started = performance.now();
    for (let request = 0; request < 2; request++) {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        if (version === 2) await stopV2(sprite, requestSignal);
        else {
            try { await startupStep(requestSignal, () => sprite.restart()); }
            catch { signal.throwIfAborted(); } // Even a failed response can accompany a successful restart.
        }
        const until = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        while (!until.aborted) {
            const elapsed = performance.now() - started;
            const value = await probe(useBootId ? bootFile : '/proc/uptime', until).catch(() => '');
            if (useBootId) {
                if (validId.test(value) && value.toLowerCase() !== id.toLowerCase()) return;
            } else {
                // /proc/uptime truncates to hundredths. Require a boot after the first request.
                const uptime = value.split(/\s+/)[0];
                if (/^\d+(?:\.\d+)?$/.test(uptime) && Number(uptime) * 1000 + 10 < elapsed) return;
            }
            await delay(1000, undefined, { signal: until }).catch(error => { if (!until.aborted) throw error; });
        }
        signal.throwIfAborted();
    }
    throw new Error('Could not verify Sprite restart after two attempts');
}
