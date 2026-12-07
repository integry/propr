import { McpError } from './config.js';
import type { EpicDispatch } from './epicDispatchPolicy.js';
import { gatePlanStart, PlanPreflightRefusedError, type PlanPreflightGate } from '../routes/planPreflightGate.js';

/**
 * The preflight of an `implement_plan` start that runs unattended (`useEpic` or `autoMerge`).
 * Runs after the dispatch policy accepted the selection (its own errors stay as they are) and
 * before any claim, queue row or dispatch. A start of issues by hand, with neither option, has none.
 */
export async function implementPlanPreflight(args: Record<string, unknown> & {
  planId?: unknown; repository?: unknown; issues?: unknown; useEpic?: unknown; autoMerge?: unknown; acknowledgePreflight?: unknown;
}, dispatch: Pick<EpicDispatch, 'mode'>, options: { dependencyCycle?: readonly number[] | null } = {}): Promise<PlanPreflightGate | null> {
  if (!args.useEpic && !args.autoMerge) return null;
  try {
    return await gatePlanStart({ draftId: String(args.planId), repository: String(args.repository), selected: args.issues as number[],
      mode: args.useEpic ? dispatch.mode : 'auto-merge', acknowledge: args.acknowledgePreflight === true, source: 'mcp',
      dependencyCycle: options.dependencyCycle });
  } catch (error) {
    if (error instanceof PlanPreflightRefusedError) {
      throw new McpError(error.code, error.message, error.status, { stage: 'precondition', retryable: false, details: { preflight: error.preflight } });
    }
    throw error;
  }
}
