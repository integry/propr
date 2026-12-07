/**
 * The review prompt's scope-exclusion text that depends only on
 * `@propr/shared`, so the prompt builder stays free of database imports: the
 * binding scope exclusions section and the rule for findings a validation
 * demoted as out of scope.
 */
import { OUT_OF_SCOPE_DECLINES_REVIEW_GUIDANCE, SCOPE_EXCLUSIONS_REVIEW_GUIDANCE } from '@propr/shared';

/**
 * How the review prompt's declined findings section names a finding a
 * validation demoted as out of scope (see `reviewDeclinedFindings.ts`).
 */
export const OUT_OF_SCOPE_DECLINE_LABEL = 'demoted as `out_of_scope`';

/**
 * Binding scope exclusions; rendered whenever the option is defined, with a
 * notice once the budget emptied it. It follows the objective and precedes the
 * authorized follow-up requests, which are newer and override it.
 */
export function buildScopeExclusionsSection(scopeExclusions: string | undefined): string {
    if (scopeExclusions === undefined) return '';
    return `\n**BINDING SCOPE EXCLUSIONS (the issue's "Out of scope" / "Non-goals" sections and the plan's constraints):**\n${SCOPE_EXCLUSIONS_REVIEW_GUIDANCE}\n\n${scopeExclusions || '[Scope exclusions omitted to fit the PR review context budget; the rules above still apply to the exclusions of the linked issues and the plan.]'}\n`;
}

/** The out-of-scope rule, only when the declined findings list names such a demotion; otherwise nothing. */
export function outOfScopeDeclinesGuidance(declinedFindings: string | undefined): string[] {
    return declinedFindings?.includes(OUT_OF_SCOPE_DECLINE_LABEL) ? [OUT_OF_SCOPE_DECLINES_REVIEW_GUIDANCE] : [];
}
