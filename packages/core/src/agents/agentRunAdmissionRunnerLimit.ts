import logger from '../utils/logger.js';

/**
 * The runner a holder is charged to: its id (recorded on the holder) and its
 * limit. `refreshLimit`, when given, is read again before every acquire
 * attempt and replaces `limit`: the effective limit, the lower of what the
 * runner infers and what the operator set, so a change applies to waiters
 * without a drain. Like alias ceilings, the limit is outside the fenced
 * configuration identity; lowering it stops no running run and admits none
 * until the runner's count is under it.
 */
export interface AdmissionRunnerRef { id: string; limit?: number; refreshLimit?: () => number | undefined | Promise<number | undefined> }

/** The runner limit one admission passes on its acquires: `arg` is the script argument ('' = unlimited). */
export function admissionRunnerLimit(runner: AdmissionRunnerRef) {
    let value = runner.limit;
    return {
        get value() { return value; },
        get arg() { return value === undefined ? '' : String(value); },
        /** Reads the limit again; a failed read keeps the last one. */
        async refresh() {
            if (!runner.refreshLimit) return;
            try { value = await runner.refreshLimit(); }
            catch (error) { logger.warn({ runner: runner.id, error: String(error) }, 'Could not read the runner limit; keeping the last one'); }
        },
    };
}
