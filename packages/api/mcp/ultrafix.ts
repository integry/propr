import { loadUltrafixValidation, loadUltrafixMaxCycles, loadUltrafixRatingGoal } from '@propr/core';
import { z } from 'zod';
import { ultrafixInstructionText, ultrafixRoleArgs, type UltrafixRoles, ULTRAFIX_MODEL_TOKEN, ULTRAFIX_VALIDATION_MODES } from '@propr/shared';

/** Tools whose receipt follows a posted `/ultrafix` command through the review/fix loop. */
export const ULTRAFIX_COMMAND_TOOLS: readonly string[] = ['run_ultrafix', 'start_ultrafix'];

export const isUltrafixCommandTool = (tool: string): boolean => ULTRAFIX_COMMAND_TOOLS.includes(tool);

/**
 * No literal default: an omitted goal resolves at call time from the instance's
 * `ultrafix_rating_goal`, so the MCP surface never disagrees with the setting.
 */
export const ultrafixGoalSchema = z.number().int().min(1).max(10).optional()
  .describe('Review score (1-10) the loop stops at. Defaults to the instance ultrafix rating goal (ultrafix_rating_goal).');

/** The goal a caller asked for, or the instance rating goal when they omitted it. */
export async function resolveUltrafixGoal(goal: number | undefined): Promise<number> {
  return goal ?? await loadUltrafixRatingGoal();
}

/** The cycle bound a caller asked for, or the instance `ultrafix_max_cycles` when they omitted it. */
export async function resolveUltrafixMaxCycles(maxCycles: number | undefined): Promise<number> {
  return maxCycles ?? await loadUltrafixMaxCycles();
}

/**
 * The loop's `validate=` key. Omitted: the instance `ultrafix_validation`
 * applies when the posted command is taken up.
 */
export const ultrafixValidationSchema = z.enum(ULTRAFIX_VALIDATION_MODES).optional()
  .describe('When the loop validates findings before a fix: off (never), static (findings without executed evidence, every cycle) or on_stall (all selected findings once the score has stalled for 2 reviews). Defaults to the instance ultrafix_validation.');

export const ultrafixRoleShape = {
  reviewModel: z.string().regex(ULTRAFIX_MODEL_TOKEN).optional().describe('Reviewer model alias or agent:model.'),
  fixModel: z.string().regex(ULTRAFIX_MODEL_TOKEN).optional().describe('Fixer model alias or agent:model; omitted uses the PR model.'),
  independent: z.boolean().optional().describe('Pin two distinct physical models for every review and fix. Omitted uses the instance setting.'),
};

/** The `/ultrafix` command line an MCP tool posts. */
export function ultrafixCommandLine(goal: number, maxCycles: number, validation?: string, roles: UltrafixRoles = {}): string {
  return `/ultrafix goal=${goal} max=${maxCycles}${validation ? ` validate=${validation}` : ''}${ultrafixRoleArgs(roles)}`;
}

/** Posting is asynchronous. Only an explicit work list without static pre-validation
 * determines the first step before intake has seen the pending records. */
export async function ultrafixStartReceipt(instructions?: string, validation?: string) {
  const instructionsAttached = Boolean(ultrafixInstructionText(instructions));
  const fixFirst = instructionsAttached && (validation ?? await loadUltrafixValidation()) !== 'static';
  return { instructionsAttached, firstAction: fixFirst ? 'fix' : 'pending' };
}

export const ultrafixFirstStepHelp = ' Instructions are implementation requests for the first fix, alongside any pending blockers. Returns instructionsAttached and firstAction (pending until intake resolves outstanding findings or static validation; poll get_operation).';
