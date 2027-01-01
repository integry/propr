import { createHash } from 'node:crypto';
import type { Plan } from '../../claude/prompts/plannerPrompts.js';
import { parseGenerationTrace } from '../planning/traceService.js';

/** The exact stored revision, not the requested virtual route, is what review attests. */
export function planDigest(plan: Plan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

/** Unknown provenance cannot establish an independent panel. */
export function combinePlanAuthors(...groups: (readonly string[] | undefined)[]): string[] | undefined {
  if (!groups.length || groups.some(group => !group?.length)) return undefined;
  return [...new Set(groups.flatMap(group => [...group!]))];
}

export function planAuthorModels(trace: unknown, plan: Plan): string[] | undefined {
  const digest = planDigest(plan);
  const matching = parseGenerationTrace(trace).steps.filter(step => step?.data?.planDigest === digest);
  const groups = matching.map(step => {
    const authors = step.data?.authorModels;
    return Array.isArray(authors) && authors.length &&
      authors.every(author => typeof author === 'string' && author.includes(':'))
      ? authors as string[] : undefined;
  });
  return combinePlanAuthors(...groups);
}
