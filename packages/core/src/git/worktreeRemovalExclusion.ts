import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import logger from '../utils/logger.js';
import { checkWorktreeRemovalExclusion, retireWorktreeOwner, tryClaimLegacyWorktreeRemovalExclusion, type WorktreeOwnerFence } from './worktreeAttemptAuthority.js';

declare const scopeBrand: unique symbol;
/** An opaque, process-local scope over a durable exclusion row. */
export interface WorktreeRemovalScope { readonly [scopeBrand]: true }
interface RemovalOperation {
    database: Knex;
    owner: WorktreeOwnerFence;
    root: string;
    candidate: string;
    retain: boolean;
    closed: boolean;
}
const operations = new WeakMap<WorktreeRemovalScope, RemovalOperation>();

/** The scope never authorizes work on a different coordinate or after its callback exits. */
export async function verifyRemovalScope(scope: WorktreeRemovalScope, root: string, candidate: string): Promise<boolean> {
    const operation = operations.get(scope);
    if (!operation || operation.closed || operation.retain || operation.root !== root || operation.candidate !== candidate) return false;
    try {
        if (await checkWorktreeRemovalExclusion(operation.database, operation.owner, { root, candidate }) && !operation.closed && !operation.retain) return true;
    } catch (error) {
        logger.warn({ worktreePath: candidate, error: (error as Error).message }, 'Worktree removal authority check failed; retaining checkout and exclusion');
    }
    operation.retain = true;
    return false;
}

/** A partially interrupted local operation is not evidence that its claim is reusable. */
export function retainRemovalScope(scope: WorktreeRemovalScope): void {
    const operation = operations.get(scope);
    if (operation) operation.retain = true;
}

/** A normal nonzero command exit is different from a timeout, signal or missing exit evidence. */
export function knownRemovalCommandExit(error: unknown): boolean {
    const failure = error as { code?: unknown; signal?: unknown; killed?: unknown; cmd?: unknown } | null;
    return typeof failure?.cmd === 'string' && typeof failure.code === 'number' && Number.isInteger(failure.code)
        && failure.code > 0 && failure.code <= 255 && !failure.signal && !failure.killed;
}

/**
 * The scope covers only this awaited local operation, not legacy producer or
 * remote liveness. Those checks must still run at the existing boundaries.
 * No TTL: crash, uncertain completion, or DB write failure retains the row.
 */
export async function withWorktreeRemovalExclusion<T>(root: string, candidate: string,
    operation: (scope: WorktreeRemovalScope) => Promise<T>): Promise<{ claimed: true; value: T } | { claimed: false }> {
    let database: Knex;
    let owner: WorktreeOwnerFence | null;
    try {
        ({ db: database } = await import('../db/connection.js'));
        owner = await tryClaimLegacyWorktreeRemovalExclusion(database, `legacy-removal:${randomUUID()}`, { root, candidate });
    } catch (error) {
        logger.warn({ worktreePath: candidate, error: (error as Error).message }, 'Worktree removal authority unavailable; retaining checkout');
        return { claimed: false };
    }
    if (!owner) return { claimed: false };
    const scope = Object.freeze({}) as WorktreeRemovalScope;
    const state: RemovalOperation = { database, owner: Object.freeze({ ...owner }), root, candidate, retain: false, closed: false };
    operations.set(scope, state);
    let complete = false;
    try {
        const value = await operation(scope);
        complete = true;
        return { claimed: true, value };
    } finally {
        state.closed = true;
        // The only release proof here is this exact local callback's awaited
        // completion. Uncertain Git effects explicitly retain the exclusion.
        if (complete && !state.retain) {
            try {
                if (!await retireWorktreeOwner(database, state.owner, async fence => ({ ...fence, receipt: `local-removal-finished:${fence.generation}` }))) {
                    logger.warn({ worktreePath: candidate, generation: state.owner.generation }, 'Worktree removal exclusion could not be retired');
                }
            } catch (error) {
                logger.warn({ worktreePath: candidate, generation: state.owner.generation, error: (error as Error).message }, 'Worktree removal exclusion retirement unavailable; retaining claim');
            }
        } else {
            logger.warn({ worktreePath: candidate, generation: state.owner.generation }, 'Worktree removal exclusion retained for reconciliation');
        }
        operations.delete(scope);
    }
}
