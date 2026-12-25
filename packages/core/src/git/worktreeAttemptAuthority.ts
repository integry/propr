import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { Knex } from 'knex';
import { resolveRepositoryWorktreePath } from './repositoryPaths.js';
import { DURABLE_ISSUE_WORKTREE_OWNER_PREFIX, durableWorktreeRuntimeIdentity, issueDurableWorktreeAdmission, snapshotDurableWorktreeClaim, verifyDurableWorktreeAdmission, verifyDurableWorktreeClaim, matchesDurableWorktreeDispatch, type DurableIssueWorktreeAdmission, type DurableIssueWorktreeClaim } from '../queue/issueDispatchWorktreeClaimProof.js';

export type { DurableIssueWorktreeAdmission } from '../queue/issueDispatchWorktreeClaimProof.js';

import { readStagedLocalWorktreeStop, type StagedLocalWorktreeStop } from '../agents/runtime/stagedWorktreeLocalStop.js';
import type { DispatchOwnership } from '../queue/issueDispatchLedger.js';

const OWNERS = 'worktree_authority_owners';
const PATHS = 'worktree_authority_paths';
const GATE = 'worktree_authority_gate';

type ProducerKind = 'attempt' | 'goal' | 'handoff';
type OwnerKind = ProducerKind | 'removal';
export interface WorktreeOwnerFence {
    readonly generation: string;
    /** Immutable worker/runtime operation identity, supplied by a trusted lifecycle caller. */
    readonly runtimeIdentity: string;
    readonly kind: OwnerKind;
}
export interface WorktreeStopReceipt extends WorktreeOwnerFence {
    readonly receipt: string;
}
/** Caller must independently verify irreversible stop of this exact runtime and all its path users. */
export type VerifyWorktreeStopped = (owner: WorktreeOwnerFence) => Promise<WorktreeStopReceipt | null>;
type OwnerRow = {
    generation: string;
    runtime_identity: string;
    kind: OwnerKind;
    coverage: 'unknown' | 'exact';
    stop_receipt: string | null;
};
type PathRow = { path_key: string; relative_path: string; generation: string };
type ReservationPath = Pick<PathRow, 'path_key' | 'relative_path'>;
/** Trusted DB-only verifier: every potentially relevant activity is registered before use. */
export type VerifyWorktreeInventory = (tx: Knex.Transaction, relativePath: string) => Promise<boolean>;

function validIdentity(value: string): boolean {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 512 && /^[ -~]+$/.test(value);
}

/**
 * Validate exact physical checkout coordinates before a reservation. The DB namespace
 * deliberately conflates identically named paths on separate hosts, and folds ASCII
 * case to avoid false negatives on case-insensitive storage. A trusted caller must
 * provide the actual checkout root (not an inferred task/repository destination).
 * Existing components must not be aliases. Missing descendants are allowed for creation.
 * This is not a filesystem lock or proof against subsequent path replacement.
 */
function reservationPath(root: string, candidate: string): ReservationPath | null {
    try {
        if (!path.isAbsolute(root) || path.resolve(root) !== root || !lstatSync(root).isDirectory() || realpathSync(root) !== root) return null;
        if (!path.isAbsolute(candidate) || path.resolve(candidate) !== candidate) return null;
        const parts = path.relative(root, candidate).split(path.sep);
        if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9._-]+$/.test(part) || part === '.' || part === '..' || part.endsWith('.'))) return null;
        const [owner, repo, name] = parts;
        if (resolveRepositoryWorktreePath(root, owner, repo, name) !== candidate) return null;
        let current = root;
        for (const part of parts) {
            current = path.join(current, part);
            let stat;
            try { stat = lstatSync(current); } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
                throw error;
            }
            if (!stat.isDirectory() || realpathSync(current) !== current) return null;
        }
        const relative = parts.join('/');
        return { relative_path: relative, path_key: relative.toLowerCase() };
    } catch { return null; }
}

function assertRootConnection(db: Knex): void {
    // Knex.Transaction extends Knex structurally. A nested SAVEPOINT can return
    // before its outer transaction commits, so it cannot durably authorize use.
    if (db.isTransaction) throw new Error('Worktree authority requires a root database connection');
}

/** First statement is a write: even a client without BEGIN IMMEDIATE serializes reads and writes. */
async function serialized<T>(db: Knex, action: (tx: Knex.Transaction) => Promise<T>): Promise<T> {
    assertRootConnection(db);
    return db.transaction(async tx => {
        if (await tx(GATE).where({ singleton: 1 }).update({ singleton: 1 }) !== 1) throw new Error('Worktree authority gate missing');
        return action(tx);
    });
}
/** Only primitive, immutable fields cross async authority boundaries. */
function snapshotFence(owner: WorktreeOwnerFence): WorktreeOwnerFence {
    const { generation, runtimeIdentity, kind } = owner;
    return Object.freeze({ generation, runtimeIdentity, kind });
}
function snapshotLocation(location: { root: string; candidate: string }) {
    const { root, candidate } = location;
    return Object.freeze({ root, candidate });
}
function isDurableOwner(owner: WorktreeOwnerFence): boolean {
    return owner.runtimeIdentity.startsWith(DURABLE_ISSUE_WORKTREE_OWNER_PREFIX);
}
function identity(owner: WorktreeOwnerFence) {
    return { generation: owner.generation, runtime_identity: owner.runtimeIdentity, kind: owner.kind };
}
async function active(tx: Knex.Transaction, owner: WorktreeOwnerFence): Promise<OwnerRow | undefined> {
    return tx<OwnerRow>(OWNERS).where(identity(owner)).whereNull('stop_receipt').first();
}
async function createOwner(tx: Knex.Transaction, kind: OwnerKind, runtimeIdentity: string,
    coverage: OwnerRow['coverage']): Promise<WorktreeOwnerFence | null> {
    if (!validIdentity(runtimeIdentity) || await tx<OwnerRow>(OWNERS).where({ runtime_identity: runtimeIdentity }).first()) return null;
    const owner = { generation: randomUUID(), runtimeIdentity, kind };
    await tx<OwnerRow>(OWNERS).insert({ ...identity(owner), coverage, stop_receipt: null });
    return owner;
}

/**
 * Register before any path use. Unknown coverage protects the whole namespace;
 * it cannot begin while a remover has a reservation. Runtime IDs are never reused.
 * Nested calls use the original returned fence rather than starting a new owner.
 */
export async function beginWorktreeOwner(db: Knex, kind: ProducerKind, runtimeIdentity: string): Promise<WorktreeOwnerFence | null> {
    if (!['attempt', 'goal', 'handoff'].includes(kind) || !validIdentity(runtimeIdentity) || runtimeIdentity.startsWith(DURABLE_ISSUE_WORKTREE_OWNER_PREFIX)) return null;
    return serialized(db, async tx => {
        if (await tx<OwnerRow>(OWNERS).where({ kind: 'removal' }).whereNull('stop_receipt').first()) return null;
        return createOwner(tx, kind, runtimeIdentity, 'unknown');
    });
}

/** The only enrollment path for staged durable child owners. */
export async function beginDurableIssueWorktreeOwner(db: Knex, input: DurableIssueWorktreeClaim): Promise<{ owner: WorktreeOwnerFence; admission: DurableIssueWorktreeAdmission } | null> {
    const claim = snapshotDurableWorktreeClaim(input.owner, input.processIdentity);
    const owner = await serialized(db, async tx => {
        if (!await verifyDurableWorktreeClaim(tx, claim, false)
            || await tx<OwnerRow>(OWNERS).where({ kind: 'removal' }).whereNull('stop_receipt').first()) return null;
        return createOwner(tx, 'attempt', durableWorktreeRuntimeIdentity(claim), 'unknown');
    });
    return owner ? { owner, admission: issueDurableWorktreeAdmission(db, owner, claim) } : null;
}

/** Commit the pin BEFORE filesystem use. A nested use of the exact same path/fence is idempotent. */
export async function reserveWorktreePath(db: Knex, owner: WorktreeOwnerFence, root: string, candidate: string): Promise<boolean> {
    return reserveAdmittedWorktreePath(db, owner, { root, candidate });
}

export async function reserveAdmittedWorktreePath(db: Knex, owner: WorktreeOwnerFence,
    location: { root: string; candidate: string }, admission?: DurableIssueWorktreeAdmission): Promise<boolean> {
    const fence = snapshotFence(owner);
    const { root, candidate } = snapshotLocation(location);
    return serialized(db, async tx => {
        if (fence.kind === 'removal' || !await active(tx, fence)) return false;
        if (isDurableOwner(fence)) {
            if (!admission || !await verifyDurableWorktreeAdmission(db, tx, fence, admission)) return false;
        } else if (admission) return false;
        const target = reservationPath(root, candidate);
        if (!target) return false;
        const existing = await tx<PathRow>(PATHS).where({ path_key: target.path_key }).first();
        if (existing) return existing.generation === fence.generation && existing.relative_path === target.relative_path;
        await tx<PathRow>(PATHS).insert({ ...target, generation: fence.generation });
        return true;
    });
}

/** Revalidate the exact active owner and its admission before further host work. */
export async function checkWorktreeOwnerAdmission(db: Knex, owner: WorktreeOwnerFence, admission: DurableIssueWorktreeAdmission): Promise<boolean> {
    const fence = snapshotFence(owner);
    return serialized(db, async tx => Boolean(await active(tx, fence)) && await verifyDurableWorktreeAdmission(db, tx, fence, admission));
}

/**
 * Only an audited lifecycle caller may assert full inventory, including host and
 * runtime users, legacy paths and handoff paths. Every listed path must already be
 * reserved by this exact fence and no others may be omitted. Not called by the
 * legacy lifecycle: an unknown or missing owner is NOT exact coverage.
 */
export async function confirmExactWorktreeCoverage(db: Knex, owner: WorktreeOwnerFence,
    inventory: ReadonlyArray<{ root: string; candidate: string }>): Promise<boolean> {
    const fence = snapshotFence(owner);
    const locations = Object.freeze(inventory.map(snapshotLocation));
    return serialized(db, async tx => {
        if (fence.kind === 'removal' || isDurableOwner(fence) || !await active(tx, fence) || locations.length === 0) return false;
        const targets = locations.map(entry => reservationPath(entry.root, entry.candidate));
        if (targets.some(target => target === null)) return false;
        const existing = await tx<PathRow>(PATHS).where({ generation: fence.generation });
        const exact = new Map(targets.map(target => [target!.path_key, target!.relative_path]));
        if (exact.size !== locations.length || exact.size !== existing.length || existing.some(row => exact.get(row.path_key) !== row.relative_path)) return false;
        await tx<OwnerRow>(OWNERS).where(identity(fence)).update({ coverage: 'exact' });
        return true;
    });
}

/** Find an exact coordinate not pinned by any registered owner; unknown coverage is global. */
async function unclaimedRemovalTarget(tx: Knex.Transaction, root: string, candidate: string): Promise<ReservationPath | null> {
    const target = reservationPath(root, candidate);
    if (!target || await tx<OwnerRow>(OWNERS).where({ coverage: 'unknown' }).whereNull('stop_receipt').first()
        || await tx<PathRow>(PATHS).where({ path_key: target.path_key }).first()) return null;
    return target;
}

async function createRemovalOwner(tx: Knex.Transaction, runtimeIdentity: string, target: ReservationPath): Promise<WorktreeOwnerFence | null> {
    const owner = await createOwner(tx, 'removal', runtimeIdentity, 'exact');
    if (!owner) return null;
    await tx<PathRow>(PATHS).insert({ ...target, generation: owner.generation });
    return owner;
}

/**
 * Reserve the path against registered producers; NOT permission to delete it.
 * Missing/legacy activity requires an audited inventory verifier under the same
 * transaction. Docker/remote checks and all Git disposal proofs still apply.
 * No production complete-inventory verifier exists yet.
 */
export async function tryClaimWorktreeRemovalReservation(db: Knex, runtimeIdentity: string,
    location: { root: string; candidate: string }, verifyInventory?: VerifyWorktreeInventory): Promise<WorktreeOwnerFence | null> {
    if (!validIdentity(runtimeIdentity) || runtimeIdentity.startsWith(DURABLE_ISSUE_WORKTREE_OWNER_PREFIX)) return null;
    const { root, candidate } = snapshotLocation(location);
    return serialized(db, async tx => {
        const target = await unclaimedRemovalTarget(tx, root, candidate);
        if (!target || !verifyInventory || await verifyInventory(tx, target.relative_path) !== true) return null;
        return createRemovalOwner(tx, runtimeIdentity, target);
    });
}

/**
 * Compatibility exclusion for legacy job-end cleanup and idle sweep. Serializes
 * against registered producers (including staged durable owners), but does NOT
 * certify complete inventory or replace any existing legacy liveness checks.
 * Unknown registered owners, noncanonical paths and DB errors fail closed.
 */
export async function tryClaimLegacyWorktreeRemovalExclusion(db: Knex, runtimeIdentity: string,
    location: { root: string; candidate: string }): Promise<WorktreeOwnerFence | null> {
    if (!validIdentity(runtimeIdentity) || runtimeIdentity.startsWith(DURABLE_ISSUE_WORKTREE_OWNER_PREFIX)) return null;
    const { root, candidate } = snapshotLocation(location);
    return serialized(db, async tx => {
        const target = await unclaimedRemovalTarget(tx, root, candidate);
        return target ? createRemovalOwner(tx, runtimeIdentity, target) : null;
    });
}

/** The current removal fence must still be the sole exact owner of this path. */
export async function checkWorktreeRemovalExclusion(db: Knex, owner: WorktreeOwnerFence,
    location: { root: string; candidate: string }): Promise<boolean> {
    const fence = snapshotFence(owner);
    const { root, candidate } = snapshotLocation(location);
    if (fence.kind !== 'removal' || isDurableOwner(fence)) return false;
    return serialized(db, async tx => {
        const target = reservationPath(root, candidate);
        if (!target || (await active(tx, fence))?.coverage !== 'exact'
            || await tx<OwnerRow>(OWNERS).where({ coverage: 'unknown' }).whereNull('stop_receipt').first()) return false;
        const rows = await tx<PathRow>(PATHS).where({ generation: fence.generation });
        return rows.length === 1 && rows[0].path_key === target.path_key && rows[0].relative_path === target.relative_path;
    });
}

async function verifiedReceipt(owner: WorktreeOwnerFence, verifyStopped: VerifyWorktreeStopped): Promise<string | null> {
    // The verifier never receives the internal fence used for comparisons or writes.
    const proof = await verifyStopped(snapshotFence(owner));
    if (!proof) return null;
    const { generation, runtimeIdentity, kind, receipt } = proof;
    return generation === owner.generation && runtimeIdentity === owner.runtimeIdentity
        && kind === owner.kind && validIdentity(receipt) ? receipt : null;
}

/**
 * Retire only after a trusted lifecycle verifier confirms irreversible stop of
 * the exact owner. No lease age, wall clock, task state or worker heartbeat can
 * substitute for that receipt. The tombstone remains to fence stale callbacks.
 */
export async function retireWorktreeOwner(db: Knex, owner: WorktreeOwnerFence, verifyStopped: VerifyWorktreeStopped): Promise<boolean> {
    assertRootConnection(db);
    const fence = snapshotFence(owner);
    // Staged durable owners lack an audited host/runtime stop and release protocol.
    if (isDurableOwner(fence)) return false;
    const receipt = await verifiedReceipt(fence, verifyStopped);
    if (!receipt) return false;
    return serialized(db, async tx => {
        if (!await active(tx, fence) || await tx<OwnerRow>(OWNERS).where({ stop_receipt: receipt }).first()) return false;
        await tx<PathRow>(PATHS).where({ generation: fence.generation }).delete();
        await tx<OwnerRow>(OWNERS).where(identity(fence)).update({ stop_receipt: receipt });
        return true;
    });
}

/** Explicit transfer without an unpinned window; old owner must be exactly covered and stopped. */
export async function transferStoppedWorktreePaths(db: Knex, source: WorktreeOwnerFence, destination: WorktreeOwnerFence,
    verifyStopped: VerifyWorktreeStopped): Promise<boolean> {
    assertRootConnection(db);
    const from = snapshotFence(source); const to = snapshotFence(destination);
    if (from.kind === 'removal' || to.kind === 'removal' || from.generation === to.generation
        || isDurableOwner(from) || isDurableOwner(to)) return false;
    const receipt = await verifiedReceipt(from, verifyStopped);
    if (!receipt) return false;
    return serialized(db, async tx => {
        const old = await active(tx, from);
        if (old?.coverage !== 'exact' || !await active(tx, to) || await tx<OwnerRow>(OWNERS).where({ stop_receipt: receipt }).first()) return false;
        await tx<PathRow>(PATHS).where({ generation: from.generation }).update({ generation: to.generation });
        await tx<OwnerRow>(OWNERS).where(identity(from)).update({ stop_receipt: receipt });
        return true;
    });
}

/** Atomically record a positive local observation and finish this exact successful
 * ordinary child. This is intentionally NOT stop_receipt/coverage or a release:
 * other producer, recovery and host callback inventories remain unaudited. */
export async function finishDurableIssueWithLocalStopObservation(db: Knex, input: DispatchOwnership,
    stop: StagedLocalWorktreeStop, terminal: { detail: string; now: number }): Promise<boolean> {
    const { detail, now } = terminal;
    const dispatch = { ...input, identity: { ...input.identity } };
    const observed = readStagedLocalWorktreeStop(stop);
    if (!observed || observed.authority.database !== db || observed.runtime.checkoutMount.source !== observed.worktree || observed.runtime.checkoutMount.worktreesRoot !== observed.root) return false;
    const fence = snapshotFence(observed.authority.owner);
    const { admission } = observed.authority;
    if (!matchesDurableWorktreeDispatch(db, admission, dispatch)) return false;
    return serialized(db, async tx => {
        if (!await active(tx, fence) || !await verifyDurableWorktreeAdmission(db, tx, fence, admission)) return false;
        const target = reservationPath(observed.root, observed.worktree);
        if (!target || !await tx<PathRow>(PATHS).where({ ...target, generation: fence.generation }).first()) return false;
        // The narrow observation accepts exactly one reserved checkout.
        const pins = await tx<PathRow>(PATHS).where({ generation: fence.generation }).select('path_key');
        if (pins.length !== 1) return false;
        const changed = await tx('issue_dispatch_jobs').where({
            id: dispatch.jobId, dispatch_id: dispatch.identity.dispatch_id, kind: 'execution', state: 'running',
            claim_token: dispatch.token, task_key: observed.taskId,
        }).whereNull('last_finished_claim').whereNull('handoff_from').whereNull('provider_retry_error')
            .whereNotNull('runtime_started_at').whereNotNull('runtime_stopped_at').update({ state: 'completed', reason: detail, claim_token: null });
        if (changed !== 1) return false;
        await tx('worktree_local_stop_observations').insert({
            generation: fence.generation, dispatch_id: dispatch.identity.dispatch_id, dispatch_generation: dispatch.identity.generation,
            job_id: dispatch.jobId, task_id: observed.taskId, relative_path: target.relative_path,
            daemon_id: observed.runtime.daemonId, container_id: observed.runtime.containerId,
            socket_identity: observed.runtime.socketIdentity, container_path: observed.runtime.checkoutMount.destination, observed_at: now,
        });
        const storage = observed.runtime.workerStorage;
        if (storage) await tx('worktree_local_storage_observations').insert({
            generation: fence.generation, worker_container_id: storage.workerContainerId, kernel_mount_identity: storage.kernelMountIdentity,
            checkout_identity: storage.checkoutIdentity, observed_at: now,
        });
        return true;
    }).catch(() => { throw new Error('Local worktree stop observation transaction unavailable'); });
}
