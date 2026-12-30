import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import type { McpPrincipal } from './policy.js';
import { McpError } from './config.js';
import type { OperationResult } from './operations.js';

export type WorkflowHandler = (req: Request<never>, res: Response) => unknown;

function workflowErrorCode(status: number, data: unknown): string {
  if (typeof data === 'object' && data !== null && 'code' in data && typeof data.code === 'string') return data.code;
  if (status === 409) return 'PRECONDITION_FAILED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  return 'WORKFLOW_REJECTED';
}

/**
 * Mask credential-shaped substrings in place without otherwise changing the
 * text. Idempotent, so text already masked by a tool can pass through again.
 * Matches never span a line break, so masking keeps line structure and masks
 * a line the same whether it is read alone or with its neighbours.
 */
export function redactText(value: string): string {
  return value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|propr_mcp_[A-Za-z0-9_-]+)\b/g, '[redacted]')
    .replace(/Bearer[ \t]+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]');
}

/** Keys whose values are never returned, whatever their type. */
const SENSITIVE_KEY = /(?:secret|password|credential|private.?key|api.?key|access.?key|cookie|authorization|worktree.?path|stored.?path|job_data|container_env)/i;
/** `token` keys name credentials (access, bearer, instance, refresh tokens, tokenHash, …) but
 * also token counts and token-threshold settings (`input_tokens`, `token_outlier_multiplier`). */
const TOKEN_KEY = /token/i;

/** True when `value` cannot carry a credential: a number, boolean or null, or a container holding only those. */
function holdsNoText(value: unknown, depth: number): boolean {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return true;
  if (depth > 16 || typeof value !== 'object') return false;
  // Only plain containers: a Buffer or typed array of numbers may be a credential's bytes.
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every(item => holdsNoText(item, depth + 1));
}

/** A `token` key is dropped when its value could be a credential (any string, or a container holding one). */
function keepEntry(key: string, item: unknown, depth: number): boolean {
  if (SENSITIVE_KEY.test(key)) return false;
  return !TOKEN_KEY.test(key) || holdsNoText(item, depth);
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[depth limit]';
  if (typeof value === 'string' && (value.trim().startsWith('[') || value.trim().startsWith('{'))) {
    try { return JSON.stringify(redact(JSON.parse(value), depth + 1)); } catch { /* ordinary text */ }
  }
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 200).map(item => redact(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => keepEntry(key, item, depth + 1))
    .map(([key, item]) => [key, redact(item, depth + 1)]));
  return value;
}

/** Calls a fixed existing workflow handler with a verified GitHub principal.
 * No URL dispatch, HTTP loopback, synthetic session, or client-controlled headers.
 */
export async function callWorkflow(handler: WorkflowHandler, principal: McpPrincipal, input: {
  body?: Record<string, unknown>; params?: Record<string, unknown>; query?: Record<string, unknown>; idempotencyKey?: string;
  file?: Express.Multer.File; files?: Express.Multer.File[];
  planStart?: import('../routes/durablePlanIssueStart.js').PlanStartContext;
  planDependencyRequest?: import('@propr/core').GitHubRequest;
  projectResult?: (data: unknown) => unknown;
}): Promise<OperationResult> {
  let status = 200;
  let data: unknown;
  const headers = new Map<string, string>();
  const req = {
    user: principal.user, authorization: principal.authorization, planStart: input.planStart, planDependencyRequest: input.planDependencyRequest,
    params: input.params || {}, query: input.query || {}, body: input.body || {}, file: input.file, files: input.files,
    get: (name: string) => name.toLowerCase() === 'idempotency-key' ? input.idempotencyKey : undefined,
  } as unknown as Request<never>;
  const res = Object.assign(new EventEmitter(), {
    headersSent: false,
    status(code: number) { status = code; return res; },
    json(body: unknown) { data = body; res.headersSent = true; return res; },
    send(body: unknown) { data = body; res.headersSent = true; return res; },
    end() { res.headersSent = true; return res; },
    set(name: string, value: string) { headers.set(name, value); return res; },
    setHeader(name: string, value: string) { headers.set(name, value); return res; },
    type(value: string) { headers.set('Content-Type', value); return res; },
  });
  await handler(req, res as unknown as Response);
  if (status >= 400) {
    const message = typeof data === 'object' && data !== null && 'error' in data ? String(data.error) : 'Workflow rejected the request.';
    throw new McpError(workflowErrorCode(status, data), status >= 500 ? 'Workflow failed; inspect the operation and target before retrying.' : String(redact(message)), status);
  }
  const safe = redact(input.projectResult ? input.projectResult(data ?? {}) : data ?? {});
  if (Buffer.byteLength(JSON.stringify(safe)) > 256 * 1024) throw new McpError('RESULT_TOO_LARGE', 'Result exceeds 256 KiB. Request a smaller page or a specific artifact.');
  return { status, data: safe };
}
