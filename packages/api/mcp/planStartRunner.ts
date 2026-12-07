import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { db, planStartDeferral, type PlanStartExecution, type PlanStartRequest } from '@propr/core';
import type { McpPrincipal } from './policy.js';
import { McpError } from './config.js';
import type { McpGrant } from './oauth.js';
import { McpOperations } from './operations.js';
import { executeTool } from './toolExecution.js';
import type { McpTool, ToolDeps } from './tools.js';

/**
 * What a stored MCP start needs to run: the tool catalog and its dependencies once MCP is initialized.
 * `active` is false while MCP is turned off: nothing is started then, but the dependencies are still
 * used to release the receipts an interrupted start left on issues it never dispatched.
 */
export interface McpStartContext { deps: ToolDeps; catalog: McpTool[]; active?: boolean }

let resolveContext: (() => Promise<McpStartContext | null>) | null = null;

/** Registered by `mountMcp`: resolves the MCP context, or null while MCP was never initialized in this process. */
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
 *
 * A recovered start that had dispatched some of its issues and not others (`remainingIssues`) starts
 * only those: the execution receipts its interrupted run took for them are released (they were never
 * dispatched, and would refuse any new start of them), and the call is made for them alone, under a
 * key of its own per remaining set. A refusal of it names the issues that did start and the ones that
 * did not, whose receipts stay released so they can be started again. The receipts are released
 * before the start is authorized again, so a start refused because MCP is off or the grant that asked
 * was revoked still leaves those issues free to start; the refused start itself dispatches nothing.
 * Releasing them needs the MCP store, which a process where MCP was never initialized (it is off) does
 * not have: while such receipts exist the start is deferred (`PLAN_START_DEFERRED`) instead of refused,
 * so its claim, and with it the release it owes, stays stored until a process that has the store
 * recovers it. A release that fails defers it the same way.
 */
export async function runStoredMcpStart(draftId: string, request: PlanStartRequest, execution: PlanStartExecution): Promise<void> {
  const context = resolveContext ? await resolveContext() : null;
  const grantId = request.requestedBy.grantId;
  const remaining = execution.remainingIssues?.length ? execution.remainingIssues : null;
  // Claim-owned cleanup matched on the stored owner, grant and claim: it needs no authorization, and runs before any refusal.
  if (remaining && grantId) {
    const owner = { ownerId: request.requestedBy.userId, grantId, draftId, claimId: execution.claimId, issues: remaining };
    if (!context) {
      if (await mayHoldInterruptedReceipts(owner)) throw planStartDeferral('MCP is not initialized in this process, so the receipts the interrupted start left cannot be released yet.');
    } else {
      await releaseInterruptedIssueReceipts(context.deps, owner).catch(error => {
        throw planStartDeferral(`The receipts the interrupted start left could not be released: ${(error as Error)?.message ?? String(error)}`);
      });
    }
  }
  try {
    await replayStoredStart(context, draftId, request, { ...execution, remainingIssues: remaining ?? undefined });
  } catch (error) {
    if (!remaining || (error as { code?: unknown })?.code === 'PLAN_WAITING') throw error;
    throw startRefusal(request, remaining, error as { code?: string; message?: string });
  }
}

/** The stored `implement_plan` call, authorized again and made now (for `remainingIssues`, for those issues alone). */
async function replayStoredStart(context: McpStartContext | null, draftId: string, request: PlanStartRequest, execution: PlanStartExecution): Promise<void> {
  const remaining = execution.remainingIssues?.length ? execution.remainingIssues : null;
  if (!context || context.active === false) throw new McpError('MCP_UNAVAILABLE', 'MCP is turned off on this instance, so the start requested through MCP cannot run.', 503);
  const tool = context.catalog.find(candidate => candidate.name === 'implement_plan');
  const grantId = request.requestedBy.grantId;
  if (!tool || !grantId) throw new McpError('START_UNAVAILABLE', 'The stored start cannot be run on this instance.', 409);
  const principal = await context.deps.policy.principalForStoredRequest({
    ownerId: request.requestedBy.userId, grantId, grant: (request.requestedBy as { grant?: McpGrant }).grant ?? null,
  });
  // Not the original call's key (its receipt recorded the waiting answer): one per execution of the stored start.
  const idempotencyKey = remaining ? remainingIssuesKey(execution.claimId, remaining) : `plan-start-${execution.claimId}`;
  if (execution.recovered) await markInterrupted(context.deps, principal, idempotencyKey);
  const args = remaining ? { ...request.args, issues: remaining } : request.args;
  const presented = await executeTool(tool, { ...args, planId: draftId, idempotencyKey }, principal, context.deps);
  const data = presented.data as { state?: string; result?: { error?: { code?: string; message?: string }; status?: string } | null };
  if (data.state === 'failed' || data.state === 'unknown') throw startRefusal(request, null, data.result?.error);
  if (data.result?.status === 'waiting') throw Object.assign(new Error('A prerequisite plan has not landed.'), { code: 'PLAN_WAITING' });
}

/** Marks the receipt of an interrupted call under this key, so replaying it reports an unknown outcome. */
async function markInterrupted(deps: ToolDeps, principal: McpPrincipal, idempotencyKey: string): Promise<void> {
  const receipt = await deps.db('mcp_operations')
    .where({ owner_id: principal.user.id, grant_id: principal.grant.id, idempotency_key: idempotencyKey }).first('id') as { id?: string } | undefined;
  if (receipt?.id) await new McpOperations(deps.db).markInterruptedInvocations(principal, receipt.id);
}

/** The refusal of a stored start; for a partly started request it names the issues that started and the ones that did not. */
function startRefusal(request: PlanStartRequest, remaining: number[] | null, error?: { code?: string; message?: string }): Error {
  const message = error?.message || 'The plan start failed.';
  return Object.assign(new Error(remaining ? `${startedBefore(request, remaining)}${message}` : message), { code: error?.code || 'START_FAILED' });
}

/** The key of the call that starts the issues an interrupted start left: one per claim and remaining set. */
function remainingIssuesKey(claimId: string, remaining: number[]): string {
  return `plan-start-${claimId}.rest-${createHash('sha256').update(remaining.join(',')).digest('hex').slice(0, 16)}`;
}

/** The refusal's prefix for a partly started request: which issues started before the interruption, and which did not. */
function startedBefore(request: PlanStartRequest, remaining: number[]): string {
  const selected = Array.isArray(request.args.issues) ? (request.args.issues as unknown[]).map(Number) : [];
  const started = selected.filter(issue => !remaining.includes(issue));
  const list = (issues: number[]) => issues.map(issue => `#${issue}`).join(', ');
  return `The start was interrupted after starting ${list(started) || 'some issues'}; ${list(remaining)} did not start and can be started again: `;
}

interface InterruptedReceipts { ownerId: string; grantId: string; draftId: string; claimId: string; issues: number[] }

/** The ids of the calls made for this claim under the stored owner and grant. */
async function claimOperations(database: Knex, { ownerId, grantId, claimId }: InterruptedReceipts): Promise<Set<string>> {
  const prefix = `plan-start-${claimId}`;
  const operations = await database('mcp_operations').where({ owner_id: ownerId, grant_id: grantId })
    .where('idempotency_key', 'like', `${prefix}%`).select('id', 'idempotency_key') as Array<{ id: string; idempotency_key: string }>;
  return new Set(operations.filter(operation => operation.idempotency_key === prefix || operation.idempotency_key.startsWith(`${prefix}.`))
    .map(operation => operation.id));
}

/** The execution receipts (`mcp_records` issue_execution) of the given issues. */
async function issueReceipts(database: Knex, { draftId, issues }: InterruptedReceipts): Promise<Array<{ id: string; value: string }>> {
  return database('mcp_records').where({ kind: 'issue_execution' })
    .whereIn('id', issues.map(issue => `${draftId}:${issue}`)).select('id', 'value') as Promise<Array<{ id: string; value: string }>>;
}

/**
 * Whether a call made for this claim may hold a receipt of an issue it left, read without the MCP
 * store (the receipts are sealed): a call under the claim's key exists and one of the issues has a receipt.
 */
async function mayHoldInterruptedReceipts(owner: InterruptedReceipts): Promise<boolean> {
  return (await claimOperations(db, owner)).size > 0 && (await issueReceipts(db, owner)).length > 0;
}

/**
 * Releases the execution receipts (`mcp_records` issue_execution) of issues the interrupted start
 * never dispatched, when a call made for this claim (under the stored owner and grant) holds them.
 * A receipt of any other call, or one this store cannot read, is kept.
 */
async function releaseInterruptedIssueReceipts(deps: ToolDeps, owner: InterruptedReceipts): Promise<void> {
  const owned = await claimOperations(deps.db, owner);
  if (!owned.size) return;
  for (const record of await issueReceipts(deps.db, owner)) {
    let receipt: { operationId?: string };
    try { receipt = deps.policy.oauth.store.unseal<{ operationId?: string }>(record.value); } catch { continue; }
    if (receipt.operationId && owned.has(receipt.operationId)) {
      await deps.db('mcp_records').where({ kind: 'issue_execution', id: record.id, value: record.value }).delete();
    }
  }
}
