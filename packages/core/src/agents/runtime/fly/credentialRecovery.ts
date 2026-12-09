/**
 * Writing back the refreshed credentials of a Fly run whose worker was lost.
 *
 * A provider CLI may refresh its OAuth login during a run, which rotates the
 * tokens: the canonical store's refresh token is dead from then on, and the
 * only valid one is in the guest until the worker writes it back after the
 * run. When the worker dies first (a control-plane restart), recovery in the
 * next worker process collects the guest's files the same way and writes them
 * back through the same broker. What that needs and only the launching
 * process knew (which canonical store each guest path belongs to, and what
 * the run received) is kept on the control plane as a recovery record, written
 * before the Machine is created and removed once the write-back is done.
 * The record never comes from the guest.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CredentialBroker, type CredentialStoreBundle, type CredentialWriteBackResult, type ReturnedCredentialFile } from '../../credentials/broker.js';
import { credentialRunRoot } from '../../credentials/hostCredentialStaging.js';
import type { CredentialStoreKind } from '../../credentials/providerManifests.js';
import type { OperatorMutationState } from '../../credentials/operatorMutations.js';
import type { AgentType } from '../../types.js';
import logger from '../../../utils/logger.js';
import type { MachinesApi } from './api.js';
import { exportMachineFile } from './launch.js';
import { RUN } from './wrapper.js';

/** One credential store a run returns, as `prepareLaunch` staged it. */
export interface FlyCredentialRecoveryStore {
    id: string;
    provider: AgentType;
    store: CredentialStoreKind;
    canonicalRoot: string;
    /** The store's path in the guest. */
    guestPath: string;
    outputs: string[];
    baseline: Record<string, string | null>;
    operatorMutations: OperatorMutationState;
    /** The run's staged copy of each output it received (base64): a Pi refresh is merged against it. */
    received: { path: string; mode: number; content: string }[];
}

export interface FlyCredentialRecoveryRecord {
    version: 1;
    /** The agent Machine's launch name (`propr-<uuid>`). */
    machine: string;
    app: string;
    provider: AgentType;
    taskId?: string;
    stores: FlyCredentialRecoveryStore[];
}

const MACHINE_NAME = /^propr-[0-9a-f-]{36}$/;
/** A record outlives any Machine retention; older ones belong to Machines long gone. */
const RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

const recordDir = () => path.join(credentialRunRoot(), 'fly-recovery');
const recordPath = (machine: string) => {
    if (!MACHINE_NAME.test(machine)) throw new Error('Invalid Fly agent Machine name');
    return path.join(recordDir(), machine + '.json');
};

/** Written before the Machine is created, so a worker lost at any later point leaves it behind. */
export function writeFlyCredentialRecoveryRecord(record: Omit<FlyCredentialRecoveryRecord, 'version'>): void {
    const dir = recordDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    pruneRecords(dir);
    const file = recordPath(record.machine);
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...record }), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

export function removeFlyCredentialRecoveryRecord(machine: string): void {
    try { fs.rmSync(recordPath(machine), { force: true }); } catch { /* best effort */ }
}

export function readFlyCredentialRecoveryRecord(machine: string): FlyCredentialRecoveryRecord | undefined {
    let parsed: FlyCredentialRecoveryRecord;
    try { parsed = JSON.parse(fs.readFileSync(recordPath(machine), 'utf8')); } catch { return undefined; }
    return parsed?.version === 1 && parsed.machine === machine && Array.isArray(parsed.stores) ? parsed : undefined;
}

function pruneRecords(dir: string) {
    try {
        for (const name of fs.readdirSync(dir)) {
            const file = path.join(dir, name);
            if (Date.now() - fs.statSync(file).mtimeMs > RECORD_MAX_AGE_MS) fs.rmSync(file, { force: true });
        }
    } catch { /* best effort */ }
}

/**
 * Canonical stores that got a recovered token, with a counter: a launch that staged its credentials
 * before a recovery wrote one back stages them again (see `FlyMachinesRuntime.start`).
 */
let generation = 0;
const recoveredRoots = new Map<string, number>();
/** Collections in progress, by Machine ID: recovery's liveness check and a sweep share one. */
const collections = new Map<string, Promise<FlyCredentialCollection>>();

/** Whether a recovery since `mark` wrote a token back to one of `roots`. */
export function credentialsRecoveredSince(mark: number, roots: readonly string[]): boolean {
    return roots.some(root => (recoveredRoots.get(path.resolve(root)) ?? 0) > mark);
}

/** Settles once every collection in progress has written back or failed. */
export async function settleFlyCredentialRecoveries(): Promise<void> {
    await Promise.allSettled([...collections.values()]);
}

/** The part of a prepared launch whose credentials recovery may make stale. */
interface PreparedCredentials {
    launch: { name: string };
    credentialPath?: string;
    credentialRoots: string[];
    secrets: string[];
    credentialRecovery(): FlyCredentialRecoveryStore[];
}

/**
 * A run's staged credentials on the launching side. They are staged when the run starts; a lost
 * worker's Machine may meanwhile hold the login's only valid token, which a recovery (the launch's
 * own sweep, or a task's liveness check) is writing back. Before its Machine is created the run
 * waits for those recoveries and stages again if one wrote back to a store it uses, keeping its
 * launch name. `secrets` grows with every staging, so the old and new tokens both stay redacted.
 */
export class FlyRunCredentials<P extends PreparedCredentials> {
    readonly prepared: P;
    readonly secrets: string[];
    private readonly mark = generation;

    /** `prepare(name)` stages the run, keeping the launch name of an earlier staging when given one. */
    constructor(private readonly prepare: (name?: string) => P, private readonly context: { app: string; provider: AgentType; taskId?: string; run: string }) {
        this.prepared = prepare();
        this.secrets = [...this.prepared.secrets];
    }

    private current?: P;

    /**
     * The launch to dispatch, after `sweep` and every credential recovery in progress settled: staged again when
     * a recovery since the run started wrote back one of its stores. Its recovery record is written here, before
     * the Machine is created, so the next worker can write refreshed tokens back if this one is lost.
     */
    async beforeDispatch(sweep: () => Promise<void>): Promise<P> {
        await sweep();
        await settleFlyCredentialRecoveries();
        if (!this.current && credentialsRecoveredSince(this.mark, this.prepared.credentialRoots)) {
            this.current = this.prepare(this.prepared.launch.name);
            this.secrets.push(...this.current.secrets.filter(secret => !this.secrets.includes(secret)));
            logger.info({ run: this.context.run }, 'Staged the run credentials again after recovering refreshed ones from an orphaned Fly Machine');
        }
        const prepared = this.current ?? this.prepared;
        if (prepared.credentialPath) {
            try {
                writeFlyCredentialRecoveryRecord({ machine: prepared.launch.name, app: this.context.app, provider: this.context.provider, taskId: this.context.taskId, stores: prepared.credentialRecovery() });
            } catch (error) {
                logger.warn({ run: this.context.run, err: error }, 'Could not write the Fly credential recovery record; a lost worker would leave refreshed credentials on the Machine');
            }
        }
        return prepared;
    }

    removeRecoveryRecord(): void {
        removeFlyCredentialRecoveryRecord(this.prepared.launch.name);
    }
}

export type FlyCredentialCollection =
    | { ok: true; results: CredentialWriteBackResult[]; record: FlyCredentialRecoveryRecord }
    | { ok: false; reason: string; record?: FlyCredentialRecoveryRecord };

/**
 * Collects the refreshed credentials of the exited agent Machine `id` (`name`) and writes them back,
 * as the worker does after a run: the same exported files, the same broker rules. The guest's
 * credential marker is then acknowledged like a normal write-back acknowledges it (kept as
 * `workspace-pending` while a workspace result remains), and the record is removed.
 */
export function collectFlyOrphanCredentials(api: MachinesApi, id: string, name: string | undefined, workspaceRetained: boolean): Promise<FlyCredentialCollection> {
    let collection = collections.get(id);
    if (!collection) {
        collection = collect(api, id, name, workspaceRetained).finally(() => { collections.delete(id); });
        collections.set(id, collection);
    }
    return collection;
}

async function collect(api: MachinesApi, id: string, name: string | undefined, workspaceRetained: boolean): Promise<FlyCredentialCollection> {
    const record = name && MACHINE_NAME.test(name) ? readFlyCredentialRecoveryRecord(name) : undefined;
    if (!record) return { ok: false, reason: 'no recovery record for this Machine on this control plane' };
    const returned: ReturnedCredentialFile[] = [];
    try {
        for (const store of record.stores) {
            for (const relative of store.outputs) {
                const exported = await exportMachineFile(api, id, path.posix.join(store.guestPath, relative));
                if (exported === 'failed') throw new Error('the guest could not export ' + path.posix.join(store.guestPath, relative));
                if (exported) returned.push({ storeId: store.id, path: relative, ...exported });
            }
        }
    } catch (error) {
        return { ok: false, reason: 'export failed: ' + (error instanceof Error ? error.message : String(error)), record };
    }
    const stores: CredentialStoreBundle[] = record.stores.map(store => ({
        id: store.id, provider: store.provider, store: store.store, canonicalRoot: store.canonicalRoot, directories: [], skipped: [],
        outputs: store.outputs, baseline: store.baseline, operatorMutations: store.operatorMutations,
        files: store.received.map(file => ({ path: file.path, mode: file.mode, content: Buffer.from(file.content, 'base64'), mtimeMs: 0, uid: 0, gid: 0, refresh: true })),
    }));
    let results: CredentialWriteBackResult[];
    try {
        results = await new CredentialBroker({ lock: { lockRoot: path.join(credentialRunRoot(), '.locks') } }).commit({ stores, secretEnv: {} }, returned);
    } catch (error) {
        return { ok: false, reason: 'write-back failed: ' + (error instanceof Error ? error.message : String(error)), record };
    }
    const written = results.filter(result => result.outcome === 'written' || result.outcome === 'written-newer');
    if (written.length) {
        generation++;
        for (const result of written) {
            const store = record.stores.find(candidate => candidate.id === result.storeId);
            if (store) recoveredRoots.set(path.resolve(store.canonicalRoot), generation);
        }
    }
    const marker = RUN + '/credential-pending';
    const ack = await api.exec(id, workspaceRetained ? ['/bin/mv', marker, RUN + '/workspace-pending'] : ['/bin/rm', '-f', marker]).catch(() => undefined);
    // Unacknowledged, the guest still reports credentials pending; the record stays so collecting again only finds them written.
    if (ack?.exit_code === 0) removeFlyCredentialRecoveryRecord(record.machine);
    else logger.warn({ app: record.app, machine: id, provider: record.provider, taskId: record.taskId }, 'Fly credential acknowledgement failed after recovering credentials');
    return { ok: true, results, record };
}
