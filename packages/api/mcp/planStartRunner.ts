import type { PlanStartExecution, PlanStartRequest } from '@propr/core';
import { McpError } from './config.js';
import type { McpGrant } from './oauth.js';
import { McpOperations } from './operations.js';
import { executeTool } from './toolExecution.js';
import type { McpTool, ToolDeps } from './tools.js';

/** What a stored MCP start needs to run: the tool catalog and its dependencies, once MCP is initialized. */
export interface McpStartContext { deps: ToolDeps; catalog: McpTool[] }

let resolveContext: (() => Promise<McpStartContext | null>) | null = null;

/** Registered by `mountMcp`: resolves the MCP context, or null while MCP is turned off. */
export function setMcpStartContext(resolver: (() => Promise<McpStartContext | null>) | null): void {
  resolveContext = resolver;
}

/**
 * Runs a start that `implement_plan` stored while the plan waited for its prerequisites. It is
 * the same tool call, made now on behalf of the caller who asked: authorization, scopes,
 * preflight, the spend ceiling and the pause rules apply as they are now. Throws (with the
 * refusal's `code`) when the start is refused.
 *
 * The call's idempotency key is the start's execution identity, so a claim recovered after its
 * process stopped replays the receipt of a call that already ran instead of starting the plan again;
 * a receipt whose invocation was interrupted reports an unknown outcome (a refusal the owner is told of).
 */
export async function runStoredMcpStart(draftId: string, request: PlanStartRequest, execution: PlanStartExecution): Promise<void> {
  const context = resolveContext ? await resolveContext() : null;
  if (!context) throw new McpError('MCP_UNAVAILABLE', 'MCP is turned off on this instance, so the start requested through MCP cannot run.', 503);
  const tool = context.catalog.find(candidate => candidate.name === 'implement_plan');
  const grantId = request.requestedBy.grantId;
  if (!tool || !grantId) throw new McpError('START_UNAVAILABLE', 'The stored start cannot be run on this instance.', 409);
  const principal = await context.deps.policy.principalForStoredRequest({
    ownerId: request.requestedBy.userId, grantId, grant: (request.requestedBy as { grant?: McpGrant }).grant ?? null,
  });
  // Not the original call's key (its receipt recorded the waiting answer): one per execution of the stored start.
  const idempotencyKey = `plan-start-${execution.claimId}`;
  if (execution.recovered) {
    const operations = new McpOperations(context.deps.db);
    const receipt = await context.deps.db('mcp_operations')
      .where({ owner_id: principal.user.id, grant_id: principal.grant.id, idempotency_key: idempotencyKey }).first('id') as { id?: string } | undefined;
    if (receipt?.id) await operations.markInterruptedInvocations(principal, receipt.id);
  }
  const presented = await executeTool(tool, { ...request.args, planId: draftId, idempotencyKey }, principal, context.deps);
  const data = presented.data as { state?: string; result?: { error?: { code?: string; message?: string }; status?: string } | null };
  if (data.state === 'failed' || data.state === 'unknown') {
    const error = data.result?.error;
    throw Object.assign(new Error(error?.message || 'The plan start failed.'), { code: error?.code || 'START_FAILED' });
  }
  if (data.result?.status === 'waiting') throw Object.assign(new Error('A prerequisite plan has not landed.'), { code: 'PLAN_WAITING' });
}
