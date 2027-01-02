import { SCOPE_EXCLUSION_EXCEPTIONS } from './scopeExclusions.js';

/**
 * Default high-level review guidance for the `/review` command.
 *
 * This is the single source of truth for the *overridable* portion of the
 * review prompt — the part the operator-configurable `pr_review_prompt` setting
 * replaces. It is consumed in two places:
 *   - the review prompt builder (`buildReviewPrompt`) uses it at review time
 *     whenever no override has been configured, and
 *   - the Settings UI prefills the `pr_review_prompt` field with it so operators
 *     can see exactly what the override replaces before editing it.
 *
 * The mandatory structured output sections (Overall Evaluation, Actionable
 * Findings, Suggestions and Follow-ups, and the final `Score: N/10` line) are
 * NOT part of this guidance — they are always appended by the builder
 * regardless of any override, because the /fix gatherer and ultrafix score
 * extraction depend on that exact format.
 */
export const DEFAULT_REVIEW_GUIDANCE = `Review only behavior added, changed, or newly exposed by this pull request. Validate both the original objective and the correctness and safety invariants of the changed behavior; a regression introduced by the diff remains a merge blocker even when the original objective did not enumerate that invariant. Do not classify pre-existing limitations, general hardening opportunities, or adjacent architectural improvements as merge blockers. Report those separately as suggestions. Check whether newly added helpers, functions or modules duplicate code the repository already has, and flag a duplicate under the \`complexity\` category when the review uses that category. A broad redesign is actionable only when the current pull request cannot be made correct with a localized fix. Also compare the size and shape of the change with the effective objective, using the change size given above. Flag unrequested complexity as a blocker with category \`complexity\`: new abstractions, generic retry, validation, or configuration layers, and options nobody asked for; support for platforms, databases, or environments the product does not target; and a diff much larger than the effective objective implies. Flag as category \`requirement\` a change that delivers a reduced or placeholder version of what was asked while reporting it as done, such as stubbed code, skipped or deleted tests, or an implementation described as temporary or "for now". Purely stylistic points belong in Suggestions; a blocker may use category \`style\` only when it violates an explicit repository rule, which its evidence must cite. Anything you could not check from the supplied material is a review limitation: state it in the Overall Evaluation as described below, never as a finding or suggestion, and do not lower the score for it. Your response MUST contain exactly the four sections specified below.`;

/**
 * Fixed integration guidance for reviewing an epic pull request whose plan
 * resolved. It is appended after the task guidance — the default or an
 * operator `pr_review_prompt` override — and is never itself overridable: the
 * override replaces only `DEFAULT_REVIEW_GUIDANCE`.
 */
export const EPIC_INTEGRATION_REVIEW_GUIDANCE = `This pull request is an epic pull request: it combines the plan issues listed in the epic plan and progress section above, and on scope this guidance takes precedence over the guidance above. Every merged issue's pull request was already reviewed against the epic branch, so do not re-review each issue in isolation; review the epic as an integration of those issues. Look for:
- interfaces one issue built and another consumes, and mismatched assumptions between them;
- duplicated helpers and inconsistent naming or API shape across issues;
- earlier work that a later issue broke, bypassed or left dead, including leftover intermediate code;
- plan completeness: each merged issue's stated outcome still holds in the current state;
- whole-epic concerns such as migration ordering, documentation, changelog, and checks that only fail on the combined diff.
A defect confined to a single issue's change is still a blocker when it is verified, but spend the review effort on the seams between issues. The effective objective is the plan: the plan name plus each merged issue's title and summary. There is no change-size comparison for an epic review; judge unrequested complexity against the plan. In the Overall Evaluation, name the issues involved (by issue number) in each integration problem you report. When an unresolved findings from issue reviews section is present, check each carried finding against the current epic code: a finding that still holds is reported as an F# finding of this review that cites the originating issue by number; a finding that was fixed later is mentioned in the Overall Evaluation as resolved and is not a blocker. Carried findings are leads, not requirements: every blocker must still be demonstrated against the current diff as required below.`;

/**
 * Fixed guidance for findings a `/fix` run declined on this pull request. It
 * is appended after the task guidance — the default or an operator
 * `pr_review_prompt` override — only when the review prompt carries a
 * declined findings section, and is never itself overridable.
 */
export const DECLINED_FINDINGS_REVIEW_GUIDANCE = `The declined findings section above lists findings of earlier reviews that a fix run declined, each with its reason and the fix agent's explanation. First check whether the explanation supplies the evidence required by its stated reason. A supported decline is not a blocker by default: do not report it again, and do not lower the score for it. You may raise a supported decline again only with new evidence that answers its stated reason specifically:
- \`not_reproduced\`: a concrete reproduction of the failure on the current code;
- \`already_fixed\`: why the code the explanation names does not resolve it;
- \`contradicts_decision\`: why the cited decision does not cover it;
- \`immaterial\`: a reachable trigger and a consequence that matters.
Missing access, required data or evidence is not a valid decline. An unrun or skipped check does not demonstrate non-reproduction, and inability to verify a requirement does not establish immateriality. Reject an unsupported decline when the original finding still meets the actionable finding criteria on the current code; explain why the stated reason lacks evidence, and raise the finding again with the current evidence and unmet requirement. No new reproduction is required merely to establish that required verification is still missing. Do not claim that an unperformed verification passed. Restating the original finding without addressing a supported decline is not new evidence. A finding raised again is a new F# record that meets every requirement below and adds the field \`- **reraises:** <declined id>\` (for example \`- **reraises:** F3\`) as its last field. In the Overall Evaluation, list each declined finding on one line as accepted or raised again (naming the new F# id).`;

/**
 * Fixed guidance for findings that completed `/fix` runs reported as addressed
 * since the previous review. It is appended after the task guidance only when
 * the review prompt carries an addressed findings section, and is never itself
 * overridable. The verdict lines are requested, not enforced: a review that
 * omits some of them is still accepted.
 */
export const ADDRESSED_FINDINGS_REVIEW_GUIDANCE = `The findings addressed since the previous review section above lists findings of earlier reviews that a completed fix run reported as addressed, each with its title, its required behavior and the commit of the fix run. Check each one against the current code. In the Overall Evaluation, give one line per listed finding with its id and exactly one verdict: \`fixed\`, \`not fixed\`, or \`could not check\` followed by the reason. Use \`could not check\` only when the code the finding concerns is not in the material supplied to this review. A finding judged \`not fixed\` is raised again as a new F# record that meets every requirement below and adds the field \`- **reraises:** <addressed id>\` (for example \`- **reraises:** F3\`) as its last field; a finding judged \`fixed\` is not reported again.`;

/**
 * Fixed guidance for declined findings a finding validation demoted as
 * `out_of_scope`. Appended after `DECLINED_FINDINGS_REVIEW_GUIDANCE` only when
 * the declined findings section lists such a finding, so a review prompt
 * without one is unchanged; never overridable.
 */
export const OUT_OF_SCOPE_DECLINES_REVIEW_GUIDANCE = `A declined finding marked \`out_of_scope\` was demoted by a finding validation because it falls under a scope exclusion (the issue's "Out of scope" or "Non-goals" section, the plan's constraints, or a \`/scope\` decision). Unlike the other reasons, it is never raised again as an F# blocker: you may mention it again only as an S# suggestion that names the exclusion, and it does not lower the score. The only exception is a newer \`/scope\` decision or authorized follow-up request that puts the excluded work back in scope.`;

/**
 * Fixed rules for the scope exclusions section of a review prompt (an issue's
 * "Out of scope" or "Non-goals" sections and a plan brief's constraints).
 * Rendered only when that section is present, so a review of an issue without
 * one is unchanged; never overridable.
 */
export const SCOPE_EXCLUSIONS_REVIEW_GUIDANCE = 'The issue author or the plan explicitly excluded the areas below, and these exclusions bind this review. '
    + 'A finding that falls under an exclusion is not a merge blocker: report it as an S# suggestion whose title or description names the exclusion it falls under (its heading and origin), and do not lower the score for it. '
    + `${SCOPE_EXCLUSION_EXCEPTIONS} `
    + 'Such findings stay F# blockers whatever the exclusions say. '
    + 'For everything the exclusions do not cover, the original objective stays a scope anchor, not an exhaustive list of correctness invariants. '
    + 'A `/scope` decision or authorized follow-up request in the section that follows is newer than the issue and the plan: where it conflicts with an exclusion, it overrides the exclusion.';
