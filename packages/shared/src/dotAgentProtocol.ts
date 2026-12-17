/** Maximum JSON-encoded prompt carried by one Dot worker assignment. */
export const DOT_AGENT_PROMPT_MAX_BYTES = 96 * 1024;

/** Leave room for escaped MCP envelopes, the task prompt, and other metadata. */
export const DOT_AGENT_PLAN_MAX_BYTES = 256 * 1024;
export const DOT_AGENT_PLAN_MAX_FILES = 200;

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
export const DOT_REVIEW_UNCLAIMED_MESSAGE = `The Dot worker did not claim this review within ${DOT_REVIEW_CLAIM_WINDOW_MS / 60_000} minutes.`;
