import { createHash } from 'node:crypto';

/** Public facts reported by the worker, not a second review or proof of test execution. */
export interface DotImplementationValidation {
    version: 1;
    assignmentId: string;
    attempt: number;
    baseSha: string;
    patchSha256: string;
    checks: 'passed';
    selfReview: 'clear';
}

/** A disjoint encoding of the same, full lease digest. Fits the existing 64-character
 * column. Old servers only accept an untagged hex digest, so rolling upgrades fail closed.
 * Reclaim rotates the lease and selects fresh policy in the same DB update. */
export function implementationFence(hexDigest: string): string {
    return 'impl-v1:' + Buffer.from(hexDigest, 'hex').toString('base64url');
}

export function checkedImplementationValidation(value: DotImplementationValidation | undefined, patch?: string): DotImplementationValidation | undefined {
    if (value === undefined) return;
    if (!patch || !value || typeof value !== 'object' || Object.keys(value).length !== 7 ||
        value.version !== 1 || typeof value.assignmentId !== 'string' || !/^[a-z0-9_.:-]{1,255}$/i.test(value.assignmentId) ||
        !Number.isSafeInteger(value.attempt) || value.attempt < 1 ||
        typeof value.baseSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.baseSha) ||
        value.checks !== 'passed' || value.selfReview !== 'clear' ||
        value.patchSha256 !== createHash('sha256').update(patch, 'utf8').digest('hex')) {
        throw new TypeError('Invalid Dot implementation validation');
    }
    const { version, assignmentId, attempt, baseSha, patchSha256, checks, selfReview } = value;
    return { version, assignmentId, attempt, baseSha, patchSha256, checks, selfReview };
}
