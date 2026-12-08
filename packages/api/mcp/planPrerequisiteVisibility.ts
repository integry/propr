import type { Knex } from 'knex';
import { PlanPrerequisiteError, type PlanDependent, type PlanPrerequisite, type PlanWaitingState } from '@propr/core';
import type { McpPrincipal } from './policy.js';

/**
 * What an MCP grant may see of the plans linked to its plan as prerequisites or dependents: the
 * details (id, name, repository, landing) of plans in the grant's repositories only. A linked plan
 * in another repository still counts (a plan still waits for it, a deletion is still refused) but
 * is reported as `hidden: true`, with no details.
 */
export interface HiddenLinkedPlan { hidden: true; planId: null; name: null; repository: null; landedAt: null }

const HIDDEN: HiddenLinkedPlan = { hidden: true, planId: null, name: null, repository: null, landedAt: null };

function grantRepositories(principal: McpPrincipal): Set<string> {
  return new Set(principal.grant.repositories.map(repository => repository.toLowerCase()));
}

/** Whether the grant covers the repository of a linked plan. */
export function grantCoversPlan(principal: McpPrincipal, repository: string | null | undefined): boolean {
  return typeof repository === 'string' && grantRepositories(principal).has(repository.toLowerCase());
}

/** Prerequisites as the grant may see them. */
export function visiblePrerequisites(principal: McpPrincipal, prerequisites: PlanPrerequisite[]): Array<PlanPrerequisite | HiddenLinkedPlan> {
  return prerequisites.map(prerequisite => grantCoversPlan(principal, prerequisite.repository) ? prerequisite : { ...HIDDEN });
}

/** A waiting state as the grant may see it. */
export function visibleWaitingState(principal: McpPrincipal, state: PlanWaitingState | null) {
  return state ? { ...state, waitingFor: visiblePrerequisites(principal, state.waitingFor) } : null;
}

/** How a list of linked plans is named in a message: the visible ones, and a count of the others. */
export function describeLinkedPlans(principal: McpPrincipal, plans: Array<Pick<PlanPrerequisite, 'planId' | 'name' | 'repository'>>): string {
  const visible = plans.filter(plan => grantCoversPlan(principal, plan.repository));
  const hidden = plans.length - visible.length;
  const names = visible.map(plan => `"${plan.name || plan.planId}" (${plan.repository})`);
  if (hidden) names.push(`${hidden} plan${hidden === 1 ? '' : 's'} outside this grant's repositories`);
  return names.join(', ');
}

/**
 * A refused prerequisite change or deletion with the linked plans outside the grant redacted: the
 * dependents of a deletion, and the plans of a cycle (other than the plan being changed).
 */
export async function redactPrerequisiteError(principal: McpPrincipal, error: PlanPrerequisiteError, database: Knex): Promise<PlanPrerequisiteError> {
  if (error.code === 'PLAN_HAS_DEPENDENTS') {
    const dependents = (error.details?.dependents ?? []) as PlanDependent[];
    return new PlanPrerequisiteError(error.code, `This plan is a prerequisite of ${describeLinkedPlans(principal, dependents)}. Remove it from their prerequisites before deleting it.`,
      error.status, { dependents: dependents.map(dependent => grantCoversPlan(principal, dependent.repository) ? dependent : { ...HIDDEN }) });
  }
  if (error.code === 'PLAN_PREREQUISITE_CYCLE') {
    const cycle = (error.details?.cycle ?? []) as string[];
    const rows = await database('task_drafts').whereIn('draft_id', [...new Set(cycle)]).select('draft_id', 'repository') as Array<{ draft_id: string; repository: string }>;
    const repositoryOf = new Map(rows.map(row => [row.draft_id, row.repository]));
    const shown = cycle.map(planId => grantCoversPlan(principal, repositoryOf.get(planId)) ? planId : null);
    return new PlanPrerequisiteError(error.code, `These prerequisites would create a cycle: ${shown.map(planId => planId ?? '(a plan outside this grant)').join(' → ')}.`,
      error.status, { cycle: shown });
  }
  return error;
}
