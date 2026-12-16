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
