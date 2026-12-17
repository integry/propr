import { redactDetails, redactSecrets, type McpErrorEnvelope, type McpErrorStage } from './errorEnvelope.js';

export {
  MCP_SCOPES, DOT_WORKER_MCP_PATH, DOT_WORKER_RESOURCE_METADATA_PATH,
  DOT_WORKER_SCOPE, dotWorkerResource, dotWorkerPolicyEnabled, loadMcpConfig,
  type McpScope, type DotWorkerScope, type McpConfig, type LoadMcpConfigOptions,
} from '@propr/core/mcp';

/** Largest serialized tool result (`data`) the executor returns; larger results are RESULT_TOO_LARGE. */
export const MAX_TOOL_RESULT_BYTES = 256 * 1024;

/**
 * Largest JSON body accepted at /api/mcp, enforced by the endpoint's own parser
 * before authentication, and by the SDK on a body it reads itself. It matches
 * the limit every MCP request already had under the API's default parser, so no
 * existing workflow changes. A 192 KiB upload is about 256 KiB as base64, and
 * long plans fit with room to spare. The SDK default is 4 MiB.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/**
 * Largest number of array elements plus object keys in one tool call's
 * arguments, checked by the SDK before schema validation and the tool itself.
 * Every bounded tool schema needs at most a tenth of it (mcpToolInputBudget.test.ts
 * computes them; the largest is a 50-issue plan whose items each name 20
 * prerequisites); synthetic agent compositions are the only unbounded inputs,
 * and this leaves them room for dozens of models with many members each.
 */
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 15_000;

export class McpError extends Error {
  readonly stage: McpErrorStage | null;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    options: { stage?: McpErrorStage | null; retryable?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'McpError';
    this.stage = options.stage ?? null;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }

  toEnvelope(): McpErrorEnvelope {
    return {
      code: this.code,
      message: redactSecrets(this.message),
      stage: this.stage,
      retryable: this.retryable,
      status: this.status,
      ...(this.details ? { details: redactDetails(this.details) } : {}),
    };
  }
}

const present = (value: unknown) => value !== undefined && value !== null && value !== '';

/** Reject anything but exactly one of `keys` (at most one when `optional`) with an INVALID_INPUT envelope. */
export function requireExactlyOne(args: Record<string, unknown>, keys: [string, string], options: { optional?: boolean } = {}): void {
  const given = keys.filter(key => present(args[key])).length;
  if (given === 1 || (given === 0 && options.optional)) return;
  const [first, second] = keys;
  throw new McpError('INVALID_INPUT', options.optional ? `Provide at most one of ${first} or ${second}.` : `Provide exactly one of ${first} or ${second}.`, 400, {
    stage: 'validation', details: { arguments: keys },
  });
}
