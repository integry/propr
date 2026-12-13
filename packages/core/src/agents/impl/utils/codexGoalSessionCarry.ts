import fs from 'node:fs';
import path from 'node:path';
import type { GoalSessionCarry, GoalSessionLayout } from '../../runtime/goalSessionState.js';

/**
 * Codex goals on runtimes without bind mounts (Sprites, Fly Machines).
 *
 * A Codex App Server thread resumes (`thread/resume`) from its rollout file,
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`. Its
 * native goal (objective, status, usage) is not in the rollout: it lives in
 * the goals state database, `$CODEX_HOME/goals_1.sqlite` with its WAL and
 * shared-memory files. A thread resumed without that database comes back with
 * no goal. Both are carried, and nothing else: the credentials, the
 * configuration, the logs and the other state databases are per run.
 *
 * On Docker a goal's thread lives in the agent's Codex configuration, mounted
 * as `$CODEX_HOME`, alongside every other session and one shared goals
 * database. A remote step gets a per-run credential copy instead, so the goal
 * keeps its own store on the worker, carried into and out of every step (see
 * goalSessionState.ts). A thread lives in only one of the two places, so a
 * goal continues on the kind of runtime it started on.
 */

/** `$CODEX_HOME` inside a remote run, the root of the carried store. */
export const CODEX_REMOTE_HOME = '/home/node/.codex';
/** The goals state database the pinned CLI keeps native goals in. */
export const CODEX_GOALS_DATABASE = 'goals_1.sqlite';

export const CODEX_GOAL_SESSION_INCLUDE: readonly string[] = Object.freeze([
    'sessions',
    CODEX_GOALS_DATABASE,
    `${CODEX_GOALS_DATABASE}-wal`,
    `${CODEX_GOALS_DATABASE}-shm`,
]);

/** A remote goal's thread exists only in its store on the worker: Docker has no copy. */
export const CODEX_GOAL_SESSION_OUTGROWN_ADVICE = 'The Codex thread has outgrown what remote goal steps can carry, '
    + 'so this goal can\'t continue on a remote runtime. Start a new goal to continue the work.';

export const CODEX_GOAL_SESSION_LAYOUT: GoalSessionLayout = Object.freeze({
    nested: true, include: CODEX_GOAL_SESSION_INCLUDE, outgrownAdvice: CODEX_GOAL_SESSION_OUTGROWN_ADVICE,
});

/** The in-run driver handles the boundary stop itself (it pauses the goal and interrupts the turn), so SIGTERM passes through. */
export const CODEX_GOAL_SESSION_CARRY: GoalSessionCarry = Object.freeze({ ...CODEX_GOAL_SESSION_LAYOUT, root: CODEX_REMOTE_HOME });

/** Whether `name` (a store path) is the rollout of `threadId`. */
export function isCodexRolloutOf(name: string, threadId: string): boolean {
    return name.startsWith('sessions/') && name.endsWith(`-${threadId}.jsonl`) && path.posix.basename(name).startsWith('rollout-');
}

const STORES_DIR = 'codex-goal-sessions';
const SAFE_IDENTIFIER = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

/**
 * Where the per-goal stores live: `CODEX_GOAL_SESSIONS_PATH`, else under the
 * data directory (`DATA_DIR`, the volume on Fly and the data mount in
 * Compose), so a deploy or restart keeps every goal's thread; without either,
 * under the worker's scratch directory.
 */
export function codexGoalStoresRoot(environment: NodeJS.ProcessEnv = process.env): string {
    if (environment.CODEX_GOAL_SESSIONS_PATH) return path.resolve(environment.CODEX_GOAL_SESSIONS_PATH);
    return path.resolve(environment.DATA_DIR ? path.join(environment.DATA_DIR, STORES_DIR) : path.join('/tmp/git-processor', STORES_DIR));
}

export function codexGoalStoreDir(goalId: string, root: string = codexGoalStoresRoot()): string {
    if (!SAFE_IDENTIFIER.test(goalId)) throw new Error(`Invalid goal ID for a Codex goal store: ${JSON.stringify(goalId)}`);
    return path.join(root, goalId);
}

/**
 * The goal's thread cannot be resumed on the selected runtime: it lives only
 * where that runtime cannot reach. Retrying fails the same way, so the goal
 * fails and its input stays pending until the runtime is switched back.
 */
export class CodexGoalStoreError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CodexGoalStoreError';
    }
}

function ensureOwnerOnlyDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`The Codex goal store ${dir} is not a directory`);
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
 * The goal's store, created owner-only. A resumed thread needs its saved
 * store: a goal started on Docker keeps its thread in the agent's
 * configuration, and an empty store would silently start a new thread.
 */
export function prepareCodexGoalStore(goalId: string, resumeThreadId?: string, root: string = codexGoalStoresRoot()): string {
    const dir = codexGoalStoreDir(goalId, root);
    ensureOwnerOnlyDir(root);
    ensureOwnerOnlyDir(dir);
    if (resumeThreadId && !hasEntries(dir)) {
        throw new CodexGoalStoreError(`Codex thread ${resumeThreadId} is missing from the goal's session store on this worker (${dir}), so it cannot be resumed on a remote runtime. `
            + 'A goal started on Docker keeps its thread there: continue this goal on the Docker runtime, or start a new goal.');
    }
    return dir;
}

/** Refuses to resume, on Docker, a thread a remote runtime started: it exists only in the goal's store. */
export function assertCodexGoalResumableOnDocker(goalId: string | undefined, resumeThreadId?: string, root: string = codexGoalStoresRoot()): void {
    if (!goalId || !resumeThreadId || !SAFE_IDENTIFIER.test(goalId)) return;
    const dir = codexGoalStoreDir(goalId, root);
    if (!hasEntries(dir)) return;
    throw new CodexGoalStoreError(`Codex thread ${resumeThreadId} exists only in the goal's session store on this worker (${dir}), so it cannot be resumed on the Docker runtime. `
        + 'A goal started on Sprites or Fly Machines keeps its thread there: continue this goal on the runtime it started on, or start a new goal.');
}

/** Removes a goal's saved Codex session store; used when the goal is deleted. */
export async function removeCodexGoalStore(goalId: string, root: string = codexGoalStoresRoot()): Promise<void> {
    await fs.promises.rm(codexGoalStoreDir(goalId, root), { recursive: true, force: true });
}
