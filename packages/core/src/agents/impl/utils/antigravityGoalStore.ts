import fs from 'fs';
import path from 'path';
import type { GoalSessionCarry, GoalSessionLayout } from '../../runtime/goalSessionState.js';

/**
 * Antigravity goals on runtimes without bind mounts (Sprites, Fly Machines).
 *
 * On Docker a goal's conversation lives in the agent's Antigravity
 * configuration, mounted as the run's `~/.gemini`. A remote run gets only a
 * per-run copy of the credentials in a disposable home, so the conversation
 * store (the CLI's conversation databases and its per-conversation `brain/`
 * directories, which nest) is kept in a per-goal directory on the worker and
 * carried into and out of every invocation (see goalSessionState.ts).
 */

/** The disposable home the entrypoint prepares for a remote goal invocation (`PROPR_ANTIGRAVITY_RUNTIME_HOME`). */
export const ANTIGRAVITY_REMOTE_RUNTIME_HOME = '/tmp/propr-antigravity-home';
/** The CLI's state directory in that home: the root of the carried store. */
export const ANTIGRAVITY_REMOTE_GOAL_STATE_DIR = `${ANTIGRAVITY_REMOTE_RUNTIME_HOME}/.gemini`;

/**
 * Paths in the state directory that are never carried: the OAuth token and
 * settings (the entrypoint copies them from the agent's configuration into
 * every run, and writes a refreshed token back), the run's MCP configuration
 * and skills (per run, with run tokens), and caches, logs and bundled assets
 * the CLI recreates.
 */
export const ANTIGRAVITY_GOAL_STORE_EXCLUDE: readonly string[] = Object.freeze([
    'antigravity-cli/antigravity-oauth-token',
    'antigravity-cli/settings.json',
    'antigravity-cli/builtin',
    'antigravity-cli/cache',
    'antigravity-cli/crashes',
    'antigravity-cli/log',
    'config/mcp_config.json',
    'skills',
    'tmp',
]);

/**
 * A remote goal's conversation exists only in its store on the worker: Docker
 * has no copy, so a store that outgrew the seed cap cannot go on anywhere.
 */
export const ANTIGRAVITY_GOAL_STORE_OUTGROWN_ADVICE = 'The Antigravity conversation has outgrown what remote goal steps can carry, '
    + 'so this goal can\'t continue on a remote runtime. Start a new goal to continue the work.';

export const ANTIGRAVITY_GOAL_STORE_LAYOUT: GoalSessionLayout = Object.freeze({
    nested: true, exclude: ANTIGRAVITY_GOAL_STORE_EXCLUDE, outgrownAdvice: ANTIGRAVITY_GOAL_STORE_OUTGROWN_ADVICE,
});

/**
 * The conversation database of `conversationId` inside the store. A returned
 * store is only resumable when it holds this file, non-empty and changed by
 * the invocation.
 */
export function antigravityConversationDatabase(conversationId: string): string {
    return `antigravity-cli/conversations/${conversationId}.db`;
}

/** How the in-run wrapper carries the store; SIGINT is Antigravity's Ctrl+C, which ends the turn and saves the conversation. */
export const ANTIGRAVITY_GOAL_STORE_CARRY: GoalSessionCarry = Object.freeze({
    ...ANTIGRAVITY_GOAL_STORE_LAYOUT, root: ANTIGRAVITY_REMOTE_GOAL_STATE_DIR, interruptSignal: 'SIGINT' as const,
});

const DEFAULT_ANTIGRAVITY_GOAL_STORES_ROOT = path.join('/tmp/git-processor', 'antigravity-goal-sessions');
const SAFE_IDENTIFIER = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

/** Where every goal's Antigravity conversation store lives on the worker; one owner-only subdirectory per goal. */
export function antigravityGoalStoresRoot(environment: NodeJS.ProcessEnv = process.env): string {
    return path.resolve(environment.ANTIGRAVITY_GOAL_SESSIONS_PATH || DEFAULT_ANTIGRAVITY_GOAL_STORES_ROOT);
}

export function antigravityGoalStoreDir(goalId: string, root: string = antigravityGoalStoresRoot()): string {
    if (!SAFE_IDENTIFIER.test(goalId)) throw new Error(`Invalid goal ID for an Antigravity goal store: ${JSON.stringify(goalId)}`);
    return path.join(root, goalId);
}

/**
 * The goal's conversation cannot be resumed on the selected runtime: it lives
 * only where that runtime cannot reach. Retrying fails the same way, so the
 * goal fails and its input stays pending until the runtime is switched back.
 */
export class AntigravityGoalStoreError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AntigravityGoalStoreError';
    }
}

function ensureOwnerOnlyDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`The Antigravity goal store ${dir} is not a directory`);
    if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

function hasEntries(dir: string): boolean {
    try { return fs.readdirSync(dir).length > 0; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}

/**
 * The goal's store, created owner-only. Resuming a conversation needs its
 * saved store: a goal started on Docker keeps its conversation in the agent's
 * configuration, and a store that was lost cannot be replaced by an empty one,
 * which would silently start a new conversation.
 */
export function prepareAntigravityGoalStore(goalId: string, resumeConversationId?: string, root: string = antigravityGoalStoresRoot()): string {
    const dir = antigravityGoalStoreDir(goalId, root);
    ensureOwnerOnlyDir(root);
    ensureOwnerOnlyDir(dir);
    if (resumeConversationId && !hasEntries(dir)) {
        throw new AntigravityGoalStoreError(`Antigravity conversation ${resumeConversationId} is missing from the goal's conversation store on this worker (${dir}), so it cannot be resumed on a remote runtime. `
            + 'A goal started on Docker keeps its conversation there: continue this goal on the Docker runtime, or start a new goal.');
    }
    return dir;
}

/**
 * Refuses to resume, on Docker, a conversation a remote runtime started. A
 * goal started on Sprites or Fly Machines keeps its conversation only in its
 * store on the worker; Docker resumes from the agent's configuration, which
 * has no copy, so `--conversation` would fail or start over.
 */
export function assertAntigravityGoalResumableOnDocker(goalId: string | undefined, resumeConversationId?: string, root: string = antigravityGoalStoresRoot()): void {
    // A goal ID that cannot name a store never had one.
    if (!goalId || !resumeConversationId || !SAFE_IDENTIFIER.test(goalId)) return;
    const dir = antigravityGoalStoreDir(goalId, root);
    if (!hasEntries(dir)) return;
    throw new AntigravityGoalStoreError(`Antigravity conversation ${resumeConversationId} exists only in the goal's conversation store on this worker (${dir}), so it cannot be resumed on the Docker runtime. `
        + 'A goal started on Sprites or Fly Machines keeps its conversation there: continue this goal on the runtime it started on, or start a new goal.');
}

/** Removes a goal's saved Antigravity conversation store; used when the goal is deleted. */
export async function removeAntigravityGoalStore(goalId: string, root: string = antigravityGoalStoresRoot()): Promise<void> {
    await fs.promises.rm(antigravityGoalStoreDir(goalId, root), { recursive: true, force: true });
}
