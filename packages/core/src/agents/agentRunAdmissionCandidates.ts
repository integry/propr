/**
 * The runners one admission may admit an execution on: an agent's listed
 * runners, in order of preference, after placement dropped those that cannot
 * run it (see `planAgentRunPlacement`). The acquire script tries them in
 * order in one atomic step; this module holds the bookkeeping around it.
 */
import logger from '../utils/logger.js';
import type { AdmissionRunnerHooks } from './agentRunAdmission.js';
import type { AdmissionRunnerRef } from './agentRunAdmissionRunnerLimit.js';

/** One runner an execution may be admitted on: its reference, its hooks and who confirms its executions gone. */
export interface AdmissionCandidate { runner: AdmissionRunnerRef; hooks: AdmissionRunnerHooks; ownRemoval?: 'runner' | 'caller' }

/** The runners an admission may admit on, in order: its candidates, else its one runner. */
export function admissionCandidates(options: { candidates?: readonly AdmissionCandidate[] } & AdmissionCandidate): AdmissionCandidate[] {
    if (options.candidates?.length) return [...options.candidates];
    return [{ runner: options.runner, hooks: options.hooks, ownRemoval: options.ownRemoval }];
}

/**
 * How many candidates, in order, an acquire attempt may admit on: all of them
 * on the first attempt (and with no spill threshold), then the preferred one
 * alone, one more for every `spillAfterMs` the execution has waited.
 */
export function eligibleAdmissionCandidates(total: number, waitingSince: number | undefined, spillAfterMs: number | undefined, now = Date.now()): number {
    if (total <= 1 || waitingSince === undefined || !spillAfterMs || spillAfterMs <= 0) return total;
    return Math.min(total, 1 + Math.floor(Math.max(0, now - waitingSince) / spillAfterMs));
}

/**
 * An acquire reply as its code and the index (into all candidates) of the
 * candidate it names: the admitting runner, or the one whose identity is
 * missing. A reply for one candidate is a bare code naming the first of `among`.
 */
export function acquireReply(reply: unknown, among: readonly number[]): [unknown, number] {
    if (!Array.isArray(reply)) return [reply, among[0] ?? 0];
    return [Number(reply[0]), among[Number(reply[1]) - 1] ?? among[0] ?? 0];
}

/**
 * Reads each candidate's identity into `identities` and returns the
 * candidates that have one. With several candidates, one whose identity cannot
 * be read is left out (logged), so an unreachable runner does not block
 * placement on the others; a lone runner's failure fails the admission.
 */
export async function readCandidateIdentities(candidates: readonly AdmissionCandidate[], identities: Map<string, string>, instance: string): Promise<AdmissionCandidate[]> {
    const read = await Promise.all(candidates.map(async candidate => {
        try { return await candidate.hooks.identity(); }
        catch (error) {
            if (candidates.length === 1) throw error;
            logger.warn({ instance, runner: candidate.runner.id, error: (error as Error).message }, 'Agent runner identity unavailable; leaving it out of this placement');
            return '';
        }
    }));
    const kept = candidates.filter((_, index) => read[index]);
    if (kept.length === 0 || (candidates.length === 1 && kept.length !== 1)) throw new Error(`Agent admission runner ${candidates[0].runner.id} has no identity`);
    read.forEach((value, index) => { if (value) identities.set(candidates[index].runner.id, value); });
    return kept;
}
