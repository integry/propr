import { PlanImportInputError, PlannerTextSourceError } from './planningErrors.js';

const RESTRICTED_PLANNER_FAILURE = 'Plan generation failed. Detailed diagnostics are available in server logs.';
const SAFE_PLANNER_FAILURE_CLASSES: Array<{ pattern: RegExp; summary: string }> = [
  { pattern: /\b(timeout|timed out|deadline)\b/i, summary: 'Plan generation timed out.' },
  { pattern: /\b(rate limit|quota|too many requests)\b/i, summary: 'The plan generation service is rate limited. Please try again later.' },
  { pattern: /(?<![\\/])\b(?:o?auth(?:enticat(?:e|ed|ion)|orization)?|unauthori[sz]ed|forbidden|credentials?|session expired)\b(?![\\/])/i, summary: 'Plan generation could not authenticate with a required service.' },
  { pattern: /\b(cancelled|canceled|aborted)\b/i, summary: 'Plan generation was cancelled.' },
];

/**
 * The failure summary a plan's generation trace (and anything shown to its owner) may carry: the
 * message of an import input error, else a class of failure, never the raw error (it can name
 * paths, hosts or credentials). The details stay in the server logs.
 */
export function getSafePlannerFailureMessage(error: unknown): string {
  if (error instanceof PlanImportInputError || error instanceof PlannerTextSourceError) return error.message;
  const detail = error instanceof Error ? error.message.trim() : '';
  if (!detail) return RESTRICTED_PLANNER_FAILURE;
  return SAFE_PLANNER_FAILURE_CLASSES.find(({ pattern }) => pattern.test(detail))?.summary
    ?? RESTRICTED_PLANNER_FAILURE;
}
