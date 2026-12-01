import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import logger from '../utils/logger.js';
import type { ConflictDetectionResult, MergeConflictRedis } from './mergeConflictAutoResolve.js';

export const CONFLICT_PUSH_DEBOUNCE_MS = 3 * 60_000;
type PushSweep = () => Promise<ConflictDetectionResult[]>;
type PendingSweep = { pending?: PushSweep; nextRun: number };
const pushSweeps = new WeakMap<MergeConflictRedis, Map<string, PendingSweep>>();

/** Sweep the first push promptly and coalesce later pushes into one trailing sweep. */
export async function debounceConflictPush(
    redis: MergeConflictRedis, repository: string, branch: string, sweep: PushSweep,
): Promise<ConflictDetectionResult[]> {
    let branches = pushSweeps.get(redis);
    if (!branches) {
        branches = new Map();
        pushSweeps.set(redis, branches);
    }
    const key = `${repository.toLowerCase()}:${branch}`;
    const existing = branches.get(key);
    if (existing) {
        existing.pending = sweep;
        return [];
    }

    const entry: PendingSweep = { nextRun: 0 };
    branches.set(key, entry);
    const arm = () => {
        setTimeout(() => {
            const pending = entry.pending;
            entry.pending = undefined;
            if (pending) {
                void run(pending).catch(error => logger.warn({ repository, branch, error: (error as Error).message }, 'Deferred conflict sweep failed'));
            } else {
                branches.delete(key);
            }
        }, Math.max(0, entry.nextRun - Date.now())).unref();
    };
    const run = async (work: PushSweep): Promise<ConflictDetectionResult[]> => {
        entry.nextRun = Date.now() + CONFLICT_PUSH_DEBOUNCE_MS;
        try {
            return await work();
        } catch (error) {
            if (!(error instanceof GitHubRateLimitError)) throw error;
            entry.pending ??= work;
            entry.nextRun = Math.max(entry.nextRun, error.retryAt);
            return [];
        } finally {
            arm();
        }
    };
    return run(sweep);
}
