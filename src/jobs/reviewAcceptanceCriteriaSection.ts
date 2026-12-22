/** Render the verified checklist and disclose any gaps in linked-issue criteria. */
import { formatAcceptanceCriteriaList, MAX_LINKED_ISSUES_ACCEPTANCE_CRITERIA, type AcceptanceCriterion } from '@propr/shared';

/** Each criterion to verify; an unmet one is a `requirement` blocker that names its id. */
function omittedCriteriaNote(omittedIssues: readonly number[] | undefined): string {
    if (!omittedIssues?.length) return '';
    const issues = omittedIssues.map(number => `#${number}`).join(', ');
    return `\n\nOnly the first ${MAX_LINKED_ISSUES_ACCEPTANCE_CRITERIA} criteria across the linked issues are listed; some or all criteria of ${issues} were left out. Judge those issues against the objective above.`;
}

export function buildAcceptanceCriteriaSection(
    criteria: readonly AcceptanceCriterion[] | undefined, omittedIssues?: readonly number[], unparsedIssues?: readonly number[],
): string {
    const incomplete = unparsedIssues?.length
        ? `\n**ACCEPTANCE CRITERIA COVERAGE INCOMPLETE:**\nThe checklist could not be fully parsed for ${unparsedIssues.map(number => `#${number}`).join(', ')}. This does not mean those issues have no criteria. Verify against the full issue descriptions; if you cannot see or verify the full requirements, state that coverage is incomplete and do not claim readiness based on this checklist.\n`
        : '';
    if (!criteria?.length) return incomplete;
    // Several linked issues prefix each id with its issue number (`#12-AC1`).
    const source = criteria[0].id.startsWith('#') ? 'from the linked issues' : 'from the linked issue';
    return `\n**ACCEPTANCE CRITERIA (${source}; verify each one):**\n${formatAcceptanceCriteriaList(criteria)}${omittedCriteriaNote(omittedIssues)}\n\nVerify every criterion above against the base-to-head diff, whatever the implementation summary claims. In the Overall Evaluation, give one line per id stating met, not met, or not applicable, with the changed file or test that shows it. Every criterion the diff does not meet is an F# blocker with category \`requirement\`: start its title and its violatedRequirement with the id (for example \`${criteria[0].id}: ...\`). A follow-up request that explicitly changes a criterion supersedes it.\n${incomplete}`;
}
