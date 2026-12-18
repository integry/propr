/** Maximum JSON-encoded prompt carried by one Dot worker assignment. */
export const DOT_AGENT_PROMPT_MAX_BYTES = 96 * 1024;

/** Leave room for escaped MCP envelopes, the task prompt, and other metadata. */
export const DOT_AGENT_PLAN_MAX_BYTES = 256 * 1024;
export const DOT_AGENT_PLAN_MAX_FILES = 200;

/** Max JSON-encoded refinement result text, separate from the shorter public summary. */
export const DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES = 96 * 1024;

// Leave room for a patch and the rest of the MCP result with one optional screenshot.
export const DOT_PREVIEW_PNG_MAX_BYTES = 384 * 1024;
export const DOT_PREVIEW_PNG_MAX_BASE64_LENGTH = Math.ceil(DOT_PREVIEW_PNG_MAX_BYTES / 3) * 4;
export interface DotPreviewImage {
    readonly pngBase64: string;
}

export interface DotPlanFile {
    readonly path: string;
    readonly text: string;
}

export interface DotPlanOutputPayload {
    readonly inputDigest: string;
    readonly files: readonly DotPlanFile[];
}

export const DOT_AGENT_MERGE_MAX_FILES = 12;
export const DOT_AGENT_MERGE_MAX_FILE_BYTES = 16 * 1024;
export const DOT_AGENT_MERGE_MAX_BYTES = 48 * 1024;

export interface DotMergeFile {
    readonly path: string;
    readonly text: string;
}

export interface DotMergeOutputPayload {
    readonly snapshotId: string;
    readonly files: readonly DotMergeFile[];
}

/** Non-secret registration index in the existing MCP OAuth record store. */
export const DOT_OAUTH_REGISTRATION_KIND = 'dot_worker_registration';
export const MAX_DOT_OAUTH_REGISTRATIONS = 32;

/** First claim deadline for a server-authored, exact-head Dot PR review. */
export const DOT_REVIEW_CLAIM_WINDOW_MS = 45 * 60_000;
/** Actual primary runtime settings reported by a Dot worker, never inferred from its request. */
export const DOT_REVIEW_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export type DotReviewEffort = typeof DOT_REVIEW_EFFORTS[number];
export interface DotReviewExecution {
    readonly actualModel?: string;
    readonly reasoningEffort?: DotReviewEffort;
}

export const DOT_REVIEW_MODEL_ID_MAX_LENGTH = 64;
export const DOT_REVIEW_MODEL_ID_PATTERN = /^(?:dot-)?gpt-[a-z0-9][a-z0-9.-]*$/u;

export function readDotReviewExecution(value: unknown): DotReviewExecution | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(key => key !== 'actualModel' && key !== 'reasoningEffort')) return;
    const { actualModel, reasoningEffort } = value as { actualModel?: unknown; reasoningEffort?: unknown };
    if (actualModel !== undefined && (typeof actualModel !== 'string' || actualModel.length > DOT_REVIEW_MODEL_ID_MAX_LENGTH ||
        !DOT_REVIEW_MODEL_ID_PATTERN.test(actualModel))) return;
    if (reasoningEffort !== undefined && !DOT_REVIEW_EFFORTS.includes(reasoningEffort as DotReviewEffort)) return;
    if (actualModel === undefined && reasoningEffort === undefined) return;
    return {
        ...(typeof actualModel === 'string' && { actualModel }),
        ...(reasoningEffort !== undefined && { reasoningEffort: reasoningEffort as DotReviewEffort }),
    };
}

export const DOT_REVIEW_UNCLAIMED_MESSAGE = `The Dot worker did not claim this review within ${DOT_REVIEW_CLAIM_WINDOW_MS / 60_000} minutes.`;
