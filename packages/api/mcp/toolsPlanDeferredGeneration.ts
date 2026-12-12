import { ultrafixRoleShape } from './ultrafix.js';
import { z } from 'zod';
import { applyPlanDeferredGeneration, ON_PREREQUISITES_LANDED_VALUES, PlanDeferredGenerationError, readPlanDeferredGeneration, type DeferredExecutionSettings, type OnPrerequisitesLanded } from '@propr/core';
import { McpError } from './config.js';
import type { McpPrincipal } from './policy.js';
import type { ToolDeps } from './tools.js';

/**
 * Deferred generation over MCP: the `onPrerequisitesLanded` and `executionSettings` arguments of create_plan and
 * update_plan. The start a `generate_and_start` plan makes once generated and published re-runs implement_plan
 * under the grant that saved the setting, as a waiting start does.
 */

/** The arguments; built when the tools are registered (tools.js imports this module while it is still initializing). */
export function deferredGenerationShape(idSchema: z.ZodString) {
  return {
    onPrerequisitesLanded: z.enum(ON_PREREQUISITES_LANDED_VALUES).optional()
      .describe('What happens when the last plan in dependsOnPlans lands, for a plan with a prompt and no items yet: none (default; only a start implement_plan stored runs), generate (the plan is generated against the base branch as it is then and left at review, with one Inbox notification), or generate_and_start (generated, published, then started like implement_plan with executionSettings for every generated issue; preflight and the spend ceiling apply, and a failed step stops the chain with one notification). generate and generate_and_start need dependsOnPlans; generate_and_start needs executionSettings (given now or stored).'),
    executionSettings: z.object({
      models: z.array(z.object({ agent_alias: idSchema, model_name: idSchema }).strict()).min(1).max(4),
      useEpic: z.boolean().optional(), autoMerge: z.boolean().optional(),
      epicExecution: z.enum(['sequential', 'parallel', 'graph']).optional(), maxParallel: z.number().int().min(1).max(20).optional(),
      epicAdvanceOn: z.enum(['merged', 'terminal']).optional(), epicOnComplete: z.enum(['none', 'review', 'merge']).optional(),
      ...ultrafixRoleShape, runUltrafix: z.boolean().optional(), ultrafixGoal: z.number().int().min(1).max(10).optional(), ultrafixMaxCycles: z.number().int().min(1).max(10).optional(),
      ultrafixValidation: z.enum(['off', 'static', 'on_stall']).optional(), maxPlanCostUsd: z.number().positive().optional(),
    }).strict().optional()
      .describe('The implement_plan settings, without issues, a generate_and_start plan starts with (every generated issue is started). Stored in the plan execution settings; a later value replaces them.'),
  };
}

/**
 * Saves the setting (or, with neither argument, checks a prerequisite change against the stored one) in the
 * caller's transaction, after the prerequisites of the same call; a refusal becomes an MCP error.
 */
export async function applyMcpDeferredGeneration(planId: string, args: { onPrerequisitesLanded?: OnPrerequisitesLanded; executionSettings?: DeferredExecutionSettings },
  principal: McpPrincipal, database: ToolDeps['db']): Promise<void> {
  try {
    await applyPlanDeferredGeneration(database, planId, {
      ...(args.onPrerequisitesLanded !== undefined ? { onPrerequisitesLanded: args.onPrerequisitesLanded } : {}),
      ...(args.executionSettings !== undefined ? { executionSettings: args.executionSettings } : {}),
      requestedBy: { source: 'mcp', userId: principal.user.id, login: principal.user.login || null, grantId: principal.grant.id, grant: principal.grant },
    });
  } catch (error) {
    if (error instanceof PlanDeferredGenerationError) throw new McpError(error.code, error.message, error.status, { stage: 'precondition' });
    throw error;
  }
}

/** The deferred-generation fields of a plan answer: the setting, the stored execution settings and the chain's progress. */
export function deferredGenerationSummary(contextConfig: unknown) {
  const state = readPlanDeferredGeneration(contextConfig);
  return { onPrerequisitesLanded: state.onPrerequisitesLanded, executionSettings: state.executionSettings, deferredGeneration: state.progress };
}
