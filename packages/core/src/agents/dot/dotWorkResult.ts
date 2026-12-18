import {
    DOT_AGENT_PLAN_MAX_BYTES, DOT_AGENT_PLAN_MAX_FILES, DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES,
    DOT_AGENT_MERGE_MAX_BYTES, DOT_AGENT_MERGE_MAX_FILES, DOT_AGENT_MERGE_MAX_FILE_BYTES,
    type DotPlanOutputPayload, type DotMergeOutputPayload, readDotReviewExecution, type DotReviewExecution,
} from '@propr/shared';
import type { DotAgentResult } from './DotAgentQueue.js';

export function checkDotText(value: string, field: string, maximumBytes: number): void {
    if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(JSON.stringify(value)) > maximumBytes) {
        throw new TypeError(`Invalid Dot work ${field}`);
    }
}

export function validPlanEnvelope(value: DotPlanOutputPayload, maxFiles: number): boolean {
    return !!value && typeof value === 'object' && typeof value.inputDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(value.inputDigest) && Array.isArray(value.files) && value.files.length <= maxFiles &&
        value.files.every(file => file != null && typeof file.path === 'string' && typeof file.text === 'string' && file.path.length <= 64 && file.text.length <= DOT_AGENT_PLAN_MAX_BYTES) &&
        Buffer.byteLength(JSON.stringify(value)) <= DOT_AGENT_PLAN_MAX_BYTES;
}

function validMergeEnvelope(value: DotMergeOutputPayload): boolean {
    return !!value && typeof value === 'object' && typeof value.snapshotId === 'string' &&
        /^[a-f0-9]{64}$/.test(value.snapshotId) && Array.isArray(value.files) &&
        value.files.length > 0 && value.files.length <= DOT_AGENT_MERGE_MAX_FILES &&
        value.files.every(file => file != null && typeof file.path === 'string' && typeof file.text === 'string' &&
            file.path.length > 0 && file.path.length <= 255 && Buffer.byteLength(file.text) <= DOT_AGENT_MERGE_MAX_FILE_BYTES) &&
        Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= DOT_AGENT_MERGE_MAX_BYTES;
}

function checkReviewExecution(result: DotAgentResult): DotReviewExecution | undefined {
    if (result.reviewExecution === undefined) return;
    const reviewExecution = readDotReviewExecution(result.reviewExecution);
    if (!reviewExecution || result.status !== 'succeeded' || result.patch !== undefined ||
        result.planResult !== undefined || result.mergeResult !== undefined || result.previewImage !== undefined) {
        throw new TypeError('Invalid Dot review execution metadata');
    }
    return reviewExecution;
}

function checkPlanRefinementResult(result: DotAgentResult): string | undefined {
    if (result.planRefinementResult === undefined) return;
    if (result.status !== 'succeeded' || result.patch !== undefined || result.planResult !== undefined ||
        result.mergeResult !== undefined || result.reviewExecution !== undefined || result.previewImage !== undefined) {
        throw new TypeError('Invalid Dot plan refinement result envelope');
    }
    checkDotText(result.planRefinementResult, 'plan refinement result', DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES);
    return result.planRefinementResult;
}

export function checkDotResult(result: DotAgentResult): DotAgentResult {
    if (result.status !== 'succeeded' && result.status !== 'failed') throw new TypeError('Invalid Dot work outcome');
    checkDotText(result.summary, 'summary', 16 * 1024);
    if (result.patch !== undefined) {
        checkDotText(result.patch, 'patch', 128 * 1024);
        if (result.status !== 'succeeded') throw new TypeError('Failed Dot work cannot return a patch');
    }
    const planResult = result.planResult;
    if (planResult !== undefined) {
        if (result.status !== 'succeeded' || result.patch !== undefined || !validPlanEnvelope(planResult, DOT_AGENT_PLAN_MAX_FILES)) {
            throw new TypeError('Invalid Dot plan result envelope');
        }
    }
    const mergeResult = result.mergeResult;
    if (mergeResult !== undefined && (result.status !== 'succeeded' || result.patch !== undefined || planResult !== undefined || !validMergeEnvelope(mergeResult))) {
        throw new TypeError('Invalid Dot merge result envelope');
    }
    const reviewExecution = checkReviewExecution(result);
    const planRefinementResult = checkPlanRefinementResult(result);
    return {
        ...(planRefinementResult !== undefined && { planRefinementResult }),
        ...(reviewExecution && { reviewExecution }),
        status: result.status, summary: result.summary, ...(result.patch !== undefined ? { patch: result.patch } : {}),
        ...(mergeResult !== undefined ? { mergeResult: { snapshotId: mergeResult.snapshotId, files: mergeResult.files.map(({ path, text }) => ({ path, text })) } } : {}),
        ...(planResult !== undefined ? { planResult: { inputDigest: planResult.inputDigest, files: planResult.files.map(({ path, text }) => ({ path, text })) } } : {}),
    };
}
