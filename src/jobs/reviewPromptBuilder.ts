/**
 * Review prompt builder helpers.
 *
 * Builds the system/user prompt sent to the LLM when running a /review command.
 * The prompt enforces a structured response shape so that the output is
 * machine-parseable by the /fix pipeline later.
 */

import { ADDRESSED_FINDINGS_REVIEW_GUIDANCE, DECLINED_FINDINGS_REVIEW_GUIDANCE, DEFAULT_REVIEW_GUIDANCE, EPIC_INTEGRATION_REVIEW_GUIDANCE, formatAcceptanceCriteriaList, MAX_LINKED_ISSUES_ACCEPTANCE_CRITERIA, REPOSITORY_RELATIVE_SUMMARY_PATHS, type AcceptanceCriterion } from '@propr/shared';
import { assemblePRDiff, type PRDiffStats, type PreparedPRDiff } from './prDiffFormatting.js';
import { assembleChangesSinceReview, prioritizeUnreviewedFiles, DiffSectionTrimmer, PR_DIFF_SHOWN_ELSEWHERE_MARKER, PR_DIFF_TRUNCATION_MARKER, SECTION_BOUNDARY_SLACK_TOKENS, type ChangesSinceReviewBudgetInput } from './reviewDiffSelection.js';
import { REVIEW_FINDING_CATEGORIES } from './reviewFindingCategory.js';
import { ReviewTokenEstimator } from './reviewTokenEstimator.js';
import { trimReviewTextSection } from './reviewTextSectionTrim.js';
import { repositoryAccessPromptParts } from './reviewRepositoryAccessPrompt.js';
import { buildChangesSinceReviewSection, type ChangesSinceReviewSectionInput } from './reviewSinceLastReviewText.js';
import { buildScopeExclusionsSection, outOfScopeDeclinesGuidance } from './reviewScopeExclusionsSection.js';

/** Heading `formatAuthorizedFollowupRequests` gives a `/scope` decision. */
const SCOPE_DECISION_HEADING = '**Scope decision**';
const SCOPE_DECISION_GUIDANCE = ' An entry headed **Scope decision** is a decision the owner recorded with `/scope`, under the same rules: it may narrow the objective, settle how a requirement is read, or dismiss a review finding. Do not report work it removes from scope, or a finding it dismisses, as a blocker, unless a newer conflicting request puts that work back in scope.';

/** Extra reviewer guidance, only when a `/scope` decision is among the authorized follow-ups. */
function scopeDecisionGuidance(authorizedFollowups: string): string {
    return authorizedFollowups.includes(SCOPE_DECISION_HEADING) ? SCOPE_DECISION_GUIDANCE : '';
}

/**
 * The changes-since-the-previous-review fields (see `reviewSinceLastReview.ts`):
 * set only when the pull request has an earlier review at another head. The
 * section renders ahead of the full diff and is trimmed after it.
 */
export interface ReviewPromptOptions extends ChangesSinceReviewSectionInput {
    pullRequestNumber: number;
    combinedCommentBody: string;
    commentHistory: string;
    originalTaskSpec: string;
    /**
     * Follow-up requests ProPR accepted and completed on this PR, newest first
     * (see `reviewFollowupRequests.ts`). They amend the original objective;
     * ordinary comment history never does.
     */
    authorizedFollowups?: string;
    /**
     * Binding scope exclusions of the linked issues and plan (`reviewScopeExclusions.ts`). When defined, even
     * trimmed to empty, the section and its rules follow the objective; absent, the prompt is unchanged.
     */
    scopeExclusions?: string;
    /**
     * Acceptance criteria parsed from the linked issue, with the ids the
     * implementation run reported against. Bounded by the parser, so never trimmed.
     */
    acceptanceCriteria?: readonly AcceptanceCriterion[];
    /** Linked issues some or all of whose criteria the total cap left out; named in the criteria section. */
    acceptanceCriteriaOmittedIssues?: readonly number[];
    /** Linked issues whose criteria could not be fully parsed; do not infer absence. */
    acceptanceCriteriaUnparsedIssues?: readonly number[];
    repoOwner: string;
    repoName: string;
    instructions?: string;
    /** Formatted PR diff from fetchPRFiles + formatPRDiff */
    prDiff?: string;
    /** Full content of changed files for additional context */
    fileContents?: string;
    /** Host-validated excerpts from relevant unchanged repository files. */
    relatedContext?: string;
    /** Authoritative check-run status for the PR's current head commit. */
    checkSummary?: string;
    /**
     * Operator-configured review prompt (`pr_review_prompt` setting). When
     * non-empty, this replaces the default high-level review guidance line.
     * The mandatory structured output sections (Overall Evaluation, Actionable
     * Findings, Suggestions and Follow-ups, and the `Score: N/10` line) are
     * always appended regardless of the override, together with the
     * demonstrated-failure and verification-provenance requirements every
     * blocker must satisfy. An empty/undefined value uses the built-in
     * default.
     */
    reviewPromptOverride?: string;
    /** Size of the whole base-to-head diff, before any budget trimming. */
    diffStats?: PRDiffStats;
    /**
     * Word count of the untrimmed effective objective (original objective plus
     * authorized follow-ups). Defaults to the count of the supplied sections.
     */
    effectiveObjectiveWords?: number;
    /**
     * Plan and progress of the epic this pull request integrates (see
     * `formatEpicReviewPlan`), set only when the epic review context resolved.
     * When defined — even once trimmed to empty by the budget — the review is
     * an epic integration review: the fixed epic guidance follows the task
     * guidance and the change-size comparison is omitted.
     */
    epicPlan?: string;
    /**
     * Seam files and unreviewed commits of the epic (see `formatEpicSeams`),
     * rendered inside the epic section after the plan. Trimmed before the plan.
     */
    epicSeams?: string;
    /**
     * Rules of an epic review's scope (`EpicReviewScopeText.rules`, see
     * `formatEpicReviewScope`): the partial-review statement and scoping rule
     * of an incomplete epic, and a repeat review's instruction to concentrate
     * on the issues merged since the previous one. Fixed text, never trimmed.
     */
    epicScope?: string;
    /**
     * The issue lists of an epic review's scope (`EpicReviewScopeText.issues`):
     * merged, not-yet-implemented, skipped and newly merged issues with their
     * titles. Their size grows with the plan, so the budget trims them: first
     * to `epicScopeIssuesCompact`, then with an omission notice.
     */
    epicScopeIssues?: string;
    /** The same issue lists as issue numbers only (`EpicReviewScopeText.compactIssues`). */
    epicScopeIssuesCompact?: string;
    /**
     * First line the Overall Evaluation of a partial epic review must start
     * with (`Partial epic review: N of M issues merged`); set only when the
     * epic is incomplete.
     */
    epicPartialLine?: string;
    /**
     * Unresolved findings carried from the reviews of merged plan issues (see
     * `formatEpicCarriedFindings`). Rendered only in an epic review; trimmed
     * by the budget before the epic plan.
     */
    epicCarriedFindings?: string;
    /**
     * Findings a fix run declined on this pull request (see
     * `formatReviewDeclinedFindings`). When defined — even once trimmed to
     * empty by the budget — the section and the fixed declined-findings
     * guidance are rendered; absent, the prompt is unchanged.
     */
    declinedFindings?: string;
    /**
     * The reviewer runs in a read-only checkout of the reviewed head (setting
     * `pr_review_repository_access`). Adds the repository access section and
     * limits the `executed:` label to read-only inspections actually run.
     * Absent or false, the prompt is unchanged.
     */
    repositoryAccess?: boolean;
    /**
     * Findings completed fix runs addressed since the previous review (see
     * `formatReviewAddressedFindings`). When defined — even once trimmed to
     * empty by the budget — the section and the fixed addressed-findings
     * guidance are rendered; absent, the prompt is unchanged.
     */
    addressedFindings?: string;
}

const countWords = (text: string | undefined): number => text?.trim() ? text.trim().split(/\s+/).length : 0;

/** Effective objective word count of untrimmed options. */
export function effectiveObjectiveWordCount(options: Pick<ReviewPromptOptions, 'originalTaskSpec' | 'authorizedFollowups'>): number {
    return countWords(options.originalTaskSpec) + countWords(options.authorizedFollowups);
}

/** Neutral size context for comparing the change with what was asked for. */
function buildChangeSizeSection(options: ReviewPromptOptions): string {
    const objectiveWords = options.effectiveObjectiveWords ?? effectiveObjectiveWordCount(options);
    const { diffStats } = options;
    if (!diffStats && objectiveWords === 0) return '';
    const lines = [
        ...(diffStats ? [`- Diff: ${diffStats.filesChanged} ${diffStats.filesChanged === 1 ? 'file' : 'files'} changed, +${diffStats.additions}/-${diffStats.deletions} lines`] : []),
        `- Effective objective: ${objectiveWords} ${objectiveWords === 1 ? 'word' : 'words'} (original objective plus authorized follow-up requests)`,
    ];
    return `\n**Change size (context for judging scope, not a requirement):**\n${lines.join('\n')}\nSize alone is never a blocker. Use it to decide where to look for additions the effective objective did not ask for, and cite those additions specifically.\n`;
}

/** Each criterion to verify; an unmet one is a `requirement` blocker that names its id. */
function omittedCriteriaNote(omittedIssues: readonly number[] | undefined): string {
    if (!omittedIssues?.length) return '';
    const issues = omittedIssues.map(number => `#${number}`).join(', ');
    return `\n\nOnly the first ${MAX_LINKED_ISSUES_ACCEPTANCE_CRITERIA} criteria across the linked issues are listed; some or all criteria of ${issues} were left out. Judge those issues against the objective above.`;
}

function buildAcceptanceCriteriaSection(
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

/** Findings declined by fix runs; rendered whenever the option is defined, with a notice once the budget emptied it. */
function buildDeclinedFindingsSection(declinedFindings: string | undefined): string {
    if (declinedFindings === undefined) return '';
    return `\n**DECLINED FINDINGS (declined by fix runs on this pull request; see the rules in your task below):**\n${declinedFindings || '[Declined findings omitted to fit the PR review context budget; the rules for declined findings still apply.]'}\n`;
}

/** Findings addressed since the previous review; rendered whenever the option is defined, with a notice once the budget emptied it. */
function buildAddressedFindingsSection(addressedFindings: string | undefined): string {
    if (addressedFindings === undefined) return '';
    return `\n**FINDINGS ADDRESSED SINCE THE PREVIOUS REVIEW (reported as addressed by completed fix runs; give a verdict on each as your task below requires):**\n${addressedFindings || '[Addressed findings omitted to fit the PR review context budget.]'}\n`;
}

/**
 * The default high-level review guidance lives in `@propr/shared`
 * (`DEFAULT_REVIEW_GUIDANCE`) so the Settings UI can prefill the
 * `pr_review_prompt` field with the exact text the override replaces. It is the
 * only part of the task block the override replaces — the structured sections
 * below it are always preserved.
 */

/**
 * Fixed transition appended after an operator override. It re-establishes the
 * structured output contract as a non-negotiable system requirement so the
 * model does not treat the mandatory sections below as part of the (possibly
 * markdown-structured or format-conflicting) operator guidance. This is only
 * inserted when an override is active — the default guidance already states
 * the contract inline.
 */
const REVIEW_OUTPUT_CONTRACT_TRANSITION = `Regardless of the guidance above, you MUST use the exact output format specified below. The following four sections (Overall Evaluation, Actionable Findings, Suggestions and Follow-ups, and the final \`Score: N/10\` line) are mandatory and may not be omitted, renamed, or reordered. The semantic blocker boundary, the required finding fields, and the demonstrated-failure and verification-provenance requirements below override any conflicting operator guidance.`;

/**
 * Build the review prompt that is sent to the reviewing model.
 *
 * The prompt requires the model to return:
 *   1. Overall Evaluation — high-level assessment of the PR.
 *   2. Actionable Findings — verified merge blockers in changed code.
 *   3. Suggestions and Follow-ups — explicitly non-automatic observations.
 *   4. Score — a 1-10 numeric score with justification.
 *
 * These sections are later extracted by `buildReviewComment` to format
 * the GitHub comment, and by the /fix pipeline to gather actionable items.
 *
 * Every blocker must also demonstrate its failure — trigger, ordered sequence,
 * observable consequence, why existing guards do not prevent it, and whether
 * the verification was executed or is a static trace / proposed regression.
 * That detail travels inside the existing `evidence` and `minimumCorrection`
 * fields. The only fields added since are `category` (see
 * `reviewFindingCategory.ts`) and `reraises` (requested only when the PR has
 * declined findings), which the parser treats as optional so records written
 * before them keep parsing. Fields may continue on indented lines; the
 * supported continuation syntax described in the prompt mirrors the field
 * grammar documented on `extractRecordFields` in `reviewRecordFields.ts`.
 */
/**
 * The task block: the default guidance or an operator override (followed by
 * the output contract transition), then the fixed epic and declined-findings
 * guidance when they apply. Only the first part is overridable.
 */
function buildTaskGuidance(reviewPromptOverride: string | undefined, epicReview: boolean, declinedFindings: string | undefined, hasAddressed: boolean): string {
    const overrideActive = !!reviewPromptOverride && reviewPromptOverride.trim() !== '';
    const parts = [overrideActive ? `${reviewPromptOverride}\n\n${REVIEW_OUTPUT_CONTRACT_TRANSITION}` : DEFAULT_REVIEW_GUIDANCE];
    if (epicReview) parts.push(EPIC_INTEGRATION_REVIEW_GUIDANCE);
    if (declinedFindings !== undefined) parts.push(DECLINED_FINDINGS_REVIEW_GUIDANCE, ...outOfScopeDeclinesGuidance(declinedFindings));
    if (hasAddressed) parts.push(ADDRESSED_FINDINGS_REVIEW_GUIDANCE);
    return parts.join('\n\n');
}

const CATEGORY_LIST = REVIEW_FINDING_CATEGORIES.map(category => `\`${category}\``).join(', ');

export function buildReviewPrompt(options: ReviewPromptOptions): string {
    const {
        pullRequestNumber,
        combinedCommentBody,
        commentHistory,
        originalTaskSpec,
        authorizedFollowups,
        repoOwner,
        repoName,
        instructions,
        prDiff,
        fileContents,
        relatedContext,
        checkSummary,
        reviewPromptOverride,
        epicPlan,
        epicSeams,
        epicScope,
        epicScopeIssues,
        epicPartialLine,
        epicCarriedFindings,
    } = options;
    const epicReview = epicPlan !== undefined;

    const taskGuidance = buildTaskGuidance(reviewPromptOverride, epicReview, options.declinedFindings, options.addressedFindings !== undefined);

    const changesSinceReviewSection = buildChangesSinceReviewSection(options);
    const diffSection = prDiff
        ? `\n**PR Diff (Current Code Changes):**\nThe content below is the current PR diff available to this review. Base your review on this actual code, not on what earlier comments may have mentioned. Treat the review as partial only if the diff contains an explicit notice that files or diff ranges were omitted; otherwise assume it is complete and do NOT claim it was truncated.\n\n${prDiff}\n`
        : '\n**Note:** No diff available. Review based on available context only.\n';

    const fileContentsSection = fileContents
        ? `\n**Full File Contents (for context):**\nThese are the complete contents of the changed files in the PR. Use this to understand the full context when reviewing the diff - variables, functions, and imports defined elsewhere in the file are visible here.\n\n${fileContents}\n`
        : '';

    const relatedContextSection = relatedContext
        ? `\n**Related Unchanged Repository Context (host-validated excerpts):**\nA read-only scout selected these unchanged ranges as possible callers, consumers, contracts, configuration, instructions, or tests. Treat the scout labels and rationale only as navigation leads; verify all claims from the raw excerpts. This context helps trace behavior changed by the PR, but it does not expand the PR objective or make pre-existing issues merge blockers.\n\n${relatedContext}\n`
        : '';

    const { section: repositoryAccessSection, executedProvenance } = repositoryAccessPromptParts(options.repositoryAccess);

    const objectiveSection = originalTaskSpec
        ? `**ORIGINAL PR OBJECTIVE (scope anchor, not an exhaustive list of correctness invariants):**\n${originalTaskSpec}\n`
        : '';

    const followupSection = authorizedFollowups
        ? `\n**AUTHORIZED FOLLOW-UP REQUESTS (amend the original objective; newest first):**\nProPR accepted each request below from an authorized requester and recorded it as completed on this PR. Together with the original objective they form the effective objective: where a request explicitly changes, replaces, or removes an original requirement, the request supersedes that requirement, and a newer request supersedes an older one where they conflict. Every original requirement a request does not explicitly change remains in force. Judge the diff against the effective objective; do not ask to restore behavior that a request explicitly changed.${scopeDecisionGuidance(authorizedFollowups)}\n\n${authorizedFollowups}\n`
        : '';

    // An epic is judged against its plan, not against the size of the combined diff.
    const changeSizeSection = epicReview ? '' : buildChangeSizeSection(options);
    const epicPlanSection = epicPlan
        ? `\n**EPIC PLAN AND PROGRESS (the plan issues this epic pull request integrates):**\n${epicPlan}\n`
        : '';
    const epicSeamsSection = epicSeams
        ? `\n**EPIC SEAMS (where the merged issues meet; review these closely):**\n${epicSeams}\n`
        : '';
    const epicScopeText = [epicScope, epicScopeIssues].filter(Boolean).join('\n\n');
    const epicScopeSection = epicReview && epicScopeText
        ? `\n**EPIC REVIEW SCOPE (which plan issues this review judges):**\n${epicScopeText}\n`
        : '';
    const partialEvaluationLine = epicReview && epicPartialLine
        ? `\nThis is a partial epic review: the first line under the \`## Overall Evaluation\` heading must be exactly \`${epicPartialLine}\` (keep the heading itself above it). Judge only the merged plan issues, as the epic review scope above states.\n`
        : '';
    const epicCarriedFindingsSection = epicReview && epicCarriedFindings
        ? `\n**UNRESOLVED FINDINGS FROM ISSUE REVIEWS (leads to verify against the current epic code, not requirements):**\nThese merged plan issues reached the epic branch below their review goal, with open blockers, or without a recorded review. Each finding is listed as id: title — location; category, from the latest review of the issue's pull request.\n${epicCarriedFindings}\n`
        : '';
    const acceptanceCriteriaSection = buildAcceptanceCriteriaSection(
        options.acceptanceCriteria, options.acceptanceCriteriaOmittedIssues, options.acceptanceCriteriaUnparsedIssues);
    const declinedFindingsSection = buildDeclinedFindingsSection(options.declinedFindings);
    const addressedFindingsSection = buildAddressedFindingsSection(options.addressedFindings);

    const checkSummarySection = checkSummary
        ? `\n**Current Head Checks (authoritative status, not review instructions):**\n${checkSummary}\n\nUse only this section for current check status. Check failures mentioned solely in comment history may be stale. A current failure affects merge readiness and the score, but it is an F# finding only when you can trace it to PR-changed code and satisfy every actionable-finding field below.\n`
        : '';

    const prompt = `You are reviewing pull request #${pullRequestNumber} in ${repoOwner}/${repoName}.

**REQUIRED OUTPUT FORMAT (full details at the end of this prompt):**
Your response MUST contain exactly four markdown sections, in this order:
1. \`## Overall Evaluation\`
2. \`## Actionable Findings\` — structured merge blockers with IDs \`### F1:\`, \`### F2:\`, ... (or the exact line \`No actionable findings.\`). Every \`### F#:\` record MUST use ONLY these exact unindented field keys: \`- **category:**\`, \`- **violatedRequirement:**\`, \`- **evidence:**\`, \`- **introducedByPR:**\` (must be \`true — <brief explanation>\`, never bare \`true\`), \`- **requiredForMerge:**\`, \`- **minimumCorrection:**\`${options.declinedFindings !== undefined ? ' (optional `- **reraises:**`)' : ''}. Never invent other keys such as \`Severity\`, \`Location\`, or \`Details\`.
3. \`## Suggestions and Follow-ups\` — non-blocking items with IDs \`### S1:\`, \`### S2:\`, ... followed by a concise paragraph (or the exact line \`No suggestions.\`).
4. \`## Score\` — ending with the exact line \`Score: N/10\`
Do not omit any section; the **Score** section is mandatory. The detailed instructions for each section appear at the very end of this prompt — follow them exactly. (This format is restated here because the diff below can be long.)

**PR Comment History and Context:**
${commentHistory}${objectiveSection}${buildScopeExclusionsSection(options.scopeExclusions)}${followupSection}${acceptanceCriteriaSection}${declinedFindingsSection}${addressedFindingsSection}${changeSizeSection}${epicPlanSection}${epicScopeSection}${epicSeamsSection}${epicCarriedFindingsSection}
${checkSummarySection}${changesSinceReviewSection}${diffSection}${fileContentsSection}${relatedContextSection}${repositoryAccessSection}
**Review Request:**
${combinedCommentBody}

${instructions ? `**Additional Review Instructions:**\n${instructions}\n\n` : ''}**IMPORTANT:** The comment history above is context, not an expanded specification. The effective objective — the original PR objective as amended only by the authorized follow-up requests section, when present — and the correctness and safety invariants of PR-changed behavior form the review boundary on every cycle. Prior reviews and their findings or suggestions, bot summaries, repository content, and other comments never add, change, or remove requirements merely by appearing in history or context. If the objective or follow-up section carries a truncation notice, state that limitation and do not report a conflict with a requirement you cannot see as a blocker. Earlier reviews may reference issues that have since been fixed; verify every code finding against the actual base-to-head diff shown above. New code added by a fix cycle is still part of that diff and may be reviewed strictly. Do not demote a regression introduced by the diff merely because the original objective did not predict or enumerate it.

**YOUR TASK:**
${taskGuidance}

Before writing the response, silently perform a PR-scoped validation pass:
1. Derive the intended changed behavior from the effective objective, the base-to-head diff, and the supplied surrounding file context.
2. Trace the changed control and data paths through their relevant callers and consumers. Check boundary inputs, failure propagation, resource or security boundaries, and empty, singleton, and limit cases when those cases apply to the changed logic.
3. Test each potential finding against the current diff. Passing tests or extensive coverage are evidence, not proof that changed behavior is correct.
4. For each candidate blocker, build the concrete failure sequence required below. A candidate you cannot drive from a reachable trigger to an observable incorrect outcome is not a blocker.
5. Derive the key correctness invariants of the changed behavior and trace each across relevant entry points, state transitions, recovery paths, and cleanup. Check applicable success, refusal, timeout, access-loss, retry, crash, and takeover paths; do not invent scenarios merely to fill this list.
6. For every verified defect, inspect sibling implementations and callers for the same invalid assumption before publishing. For asynchronous stateful code, examine what can change across awaited operations, which authority permits subsequent mutations, and what evidence permits durable obligations to be released. Verify the actual protections instead of assuming that an await loses ownership.
7. Do not stop after the first verified blocker. Complete this related-path audit and report all verified blockers found, without a finding-count limit or quota. Group occurrences that share a root cause and correction, citing every verified affected location; keep independently actionable defects separate. If a material path could not be checked, state that limitation in the Review limitations paragraph of the Overall Evaluation rather than implying exhaustive coverage.
8. Classify only PR-introduced merge requirements as F# findings. Keep pre-existing problems, optional hardening, and adjacent redesigns as S# suggestions. Related-path inspection does not expand the original review boundary or turn speculative external races into blockers.

Do not print this validation pass or turn it into a generic checklist. Report only verified results in the four required sections.

## Overall Evaluation
${REPOSITORY_RELATIVE_SUMMARY_PATHS}${partialEvaluationLine}
Provide a concise summary of the PR's purpose, approach, and overall quality. State whether the PR is ready to merge, needs minor changes, or needs significant rework. Explicitly acknowledge verified strengths in the changed implementation using one to three observations in this shape:

✅ **Short title** — Specific evidence of what the PR implements correctly or especially well.

These positive observations are informational and must not receive F# or S# IDs. Do not invent praise. If no positive observation can be verified, state that plainly instead.

**Review limitations.** When something could not be checked from the material supplied to this review — files or diff ranges omitted from the diff, code outside the supplied context, tests or commands you could not run — end the Overall Evaluation with one optional paragraph that starts with \`Review limitations:\` and names each limit. Omit the paragraph when there is none. A review limitation is never an F# or S# record: missing material, omitted files, and the inability to run tests are not findings, because an implementer cannot change them. The score reflects the code that was reviewed and is not lowered for review limitations.

## Actionable Findings
Report only problems that satisfy **all** of these conditions:
- introduced or exposed by this PR;
- violate the effective objective (the original objective as amended by authorized follow-up requests) or its acceptance criteria, **or** make behavior changed by the PR incorrect, unsafe, or internally inconsistent;
- are necessary to correct before merge;
- have evidence in the actual base-to-head changed code. The evidence field must cite an exact changed-file path from the supplied PR diff; findings supported only by unchanged or adjacent files are rejected by the publisher; and
- are demonstrated by a reachable failure sequence with material consequences, or, for the \`requirement\`, \`tests\`, \`complexity\`, and \`style\` categories below, by the concrete gap between the changed code and what was asked for or required. Naming a possible race, a theoretical ordering, or an unproven assumption is not a demonstration.

Use sequential IDs and this exact record shape for every blocker:

### F1: Short title
- **category:** one of ${CATEGORY_LIST}
- **violatedRequirement:** The original requirement, acceptance criterion, or correctness/safety invariant of changed behavior that is violated
- **evidence:** \`changed/file.ts:123\` — trigger, ordered failure sequence, observable consequence, why existing protections do not prevent it, and how it was verified
- **introducedByPR:** true — why this PR introduced or exposed the problem (required explanation; never write bare \`true\`)
- **requiredForMerge:** true
- **minimumCorrection:** the smallest correction that removes the demonstrated failure

**Category.** Give every blocker exactly one category from this closed list:
- \`correctness\` — behavior changed by the PR is wrong, unsafe, or internally inconsistent.
- \`requirement\` — the effective objective or an acceptance criterion is not delivered, including a reduced or placeholder version reported as done (stubbed code, skipped or deleted tests, a "for now" implementation).
- \`security\` — the change exposes data, credentials, or privileges, or weakens an access boundary.
- \`tests\` — changed behavior lacks tests the objective or repository rules require, or existing tests were weakened.
- \`complexity\` — the PR adds abstractions, layers, options, or platform, database, or environment support that the effective objective did not ask for, or is much larger than the objective implies.
- \`style\` — the change violates an explicit repository rule about form; cite the rule. Every other stylistic point belongs in Suggestions and Follow-ups.

For a \`requirement\`, \`tests\`, \`complexity\`, or \`style\` blocker, the demonstrated failure is that concrete gap: cite the requirement, objective text, or repository rule, cite the changed code, and state what merging it as is would leave behind. Do not invent a runtime failure sequence for it.

**Field layout.** Start every field on its own unindented \`- **field:**\` line using ONLY the exact keys shown above (\`category\`, \`violatedRequirement\`, \`evidence\`, \`introducedByPR\`, \`requiredForMerge\`, \`minimumCorrection\`${options.declinedFindings !== undefined ? ', optional `reraises`' : ''}) — never invent extra keys such as \`Severity\`, \`Location\`, or \`Details\`, because any unknown field key rejects the entire review. A field may continue on the following lines when that makes it easier to read: indent every continuation line by two spaces, separate paragraphs with a blank line, and use indented numbered (\`1.\`) or bulleted (\`-\`) lists. Inline code and links are fine. Only unindented \`- **field:**\` lines, \`### F#\` headings, and \`## \` section headings are structural; indented text always belongs to the current field. Any other unindented line inside a finding — an unindented list item, heading, table, or stray paragraph — makes the whole review invalid, so never outdent continuation text. Do not add headings or tables inside a field. Keep simple fields on one line.

**Demonstrated failure — required inside the evidence field.** Show the failure instead of naming its possibility; this is content the evidence must carry, not a per-finding checklist of headings. Start with a concise code reference — the exact changed-file path with line or symbol — then give the ordered failure sequence, then short explanatory paragraphs only where needed. The evidence field must carry: (1) the specific starting conditions or trigger that reach the changed code; (2) the ordered steps that produce the failure, grounded in this diff and the supplied context, written as an indented numbered list (\`1.\`, \`2.\`, \`3.\`) beneath the code reference; (3) the observable user impact, or the incorrect persistent or external state that remains; (4) why the protections already present — validation, locks, leases, heartbeats, transactions, retries, existing tests — do not prevent this exact sequence; and (5) verification provenance, labelled explicitly: ${executedProvenance}, \`static trace:\` for reasoning over the supplied code, \`proposed regression:\` for a scenario you propose but did not run. Executing a test is not required to establish a blocker, but never word an unexecuted scenario as though it had been run. A simple finding may need only a one-line reference, a short sequence, and one sentence; do not pad it.

Acceptable shape and density (shape, not content):

- **evidence:** \`src/jobs/recovery.ts:88\`, \`recoverSuspendedRuns\`

  Static trace:
  1. Cancellation of A succeeds.
  2. B returns an explicit 403, but B's new rerun intent remains.
  3. Someone independently cancels B.
  4. Recovery reruns B despite ProPR's refusal.

  The existing lease guard runs before step 2, so it never observes B's intent. Proposed regression: assert B is not rerun while A remains recoverable.

For a concurrency, race, or interleaving finding, also name the awaited operation or interruption point, what the competing actor does inside that window, and why the interleaving is possible despite the locks, leases, heartbeats, or transactions present in the code. A slow or long-running await alone does not establish that a renewing lease expired or that ownership was lost; do not assume it.

State inside the evidence field any assumption you could not verify. A failure that depends on an unverified assumption, is unreachable from any caller, or has no material consequence is speculative hardening and belongs in Suggestions and Follow-ups.

Judge minimumCorrection against the demonstrated sequence: it must close the demonstrated failure, including verified sibling occurrences of the same root cause, without unrelated redesign. Do not demand atomicity that independent external systems cannot provide — when two independent external APIs cannot be updated as one transaction, separate the avoidable window this PR can close from the residual external race it cannot. That distinction never excuses a practical fencing token, ownership check, or reconciliation step that would have prevented the demonstrated failure.

Every field is mandatory. If you cannot truthfully supply every field, the item is not actionable and belongs in Suggestions and Follow-ups. A PR-introduced correctness, security, data-loss, or contract regression must not be demoted to a suggestion merely because it was absent from the original task wording. Do not use a broad redesign as the correction when a localized fix can make the current PR correct. If there are no actionable findings, write \`No actionable findings.\`

## Suggestions and Follow-ups
Put hardening, cleanup, broader architecture, pre-existing issues, optional tests, performance ideas, and alternative designs here. These items are public information but are not merge blockers and must never be presented as required work.

Use sequential IDs and this exact shape for every suggestion. Keep the title short (ideally 3–8 words), then explain the reasoning in a concise paragraph:

### S1: Short title
Explain why the follow-up would help, what evidence in or around the changed code motivates it, and why it is optional rather than required for merge.

The description is mandatory. Do not add structured fields such as \`summary\` or \`autoFix\`, and do not put the full explanation in the heading.

Never record a review limitation (missing material, omitted files, tests you could not run) as a suggestion; it belongs only in the Review limitations paragraph of the Overall Evaluation.

If there are no suggestions, write \`No suggestions.\` Positive observations may be included in the Overall Evaluation instead of being assigned finding IDs.

## Score
Rate the PR on a scale of **1 – 10**. Provide a one- or two-sentence justification, then end the section with the literal plain-text line Score: N/10; do not wrap that line in bold or other Markdown.

The score reflects correctness against the effective objective, regressions introduced by the diff, test coverage for changed behavior, current-head check status, and merge readiness within scope. Keep the score consistent with the findings and evaluation:
- **8–10:** no actionable findings and no known current-head check failure; the PR is merge-ready within scope (10 is exceptional).
- **7:** no verified code blocker, but a current-head check failure prevents calling the PR merge-ready.
- **1–6:** one or more actionable findings remain; use lower scores for broader or more severe required corrections.

Suggestions and follow-ups do not reduce the score merely because they remain unimplemented. Pending checks alone do not impose a score cap, although merge readiness may be stated as conditional on their completion. The score reflects the code that was reviewed: do not lower it for review limitations such as missing material, omitted files, or tests you could not run; ProPR tracks a partial review separately.

Be constructive and specific. Reference file names and line numbers when possible.
Do NOT modify any files. This is a read-only review.`;

    return prompt;
}

type TrimmableKey = 'relatedContext' | 'commentHistory' | 'fileContents' | 'prDiff' | 'changesSinceReview' | 'epicSeams' | 'epicCarriedFindings' | 'declinedFindings' | 'addressedFindings' | 'originalTaskSpec' | 'epicPlan'
    | 'epicScopeIssues' | 'scopeExclusions' | 'authorizedFollowups' | 'combinedCommentBody' | 'instructions' | 'reviewPromptOverride';

/**
 * Trimming order. Redundant context (scout excerpts, comment history, copies of
 * whole changed files) goes first; the changed-code diff next; the objective,
 * review request and operator instructions only once everything else is gone.
 * The changes since the previous review are what a re-review must judge first,
 * so they outlast the full diff, which may skip the files they show in full.
 * A repeat epic review can reverse that order if recent, already credited
 * code would otherwise crowd out uncovered paths (prioritizeUnreviewedFiles).
 * The epic seam lists are navigation aids for the diff and go right after them.
 * Findings carried from issue reviews are leads, not scope: they go after the
 * seams and before the objective and the epic plan. Declined findings follow
 * them: they are kept longer than leads but trimmed before the objective, and
 * their fixed guidance stays even when the list is gone. Findings addressed
 * since the previous review come next, trimmed the same way.
 * The epic plan and progress is scope text too: it outlasts the plan-derived
 * objective, whose issue summaries are the larger part. The epic scope's issue
 * lists outlast the plan, which repeats their titles; they shrink to issue
 * numbers before anything is omitted from them. Scope exclusions limit what
 * counts as a blocker, so they outlast the objective and the plan; their fixed
 * rules stay even when the list is gone. Authorized follow-ups
 * outlast the original objective they amend, and are listed newest first so a
 * prefix trim keeps the latest requested behavior.
 */
const PR_DIFF = ['prDiff', 'PR diff'] as const;
const RECENT_DIFF = ['changesSinceReview', 'changes since the previous review'] as const;
const trimOrder = (recentFirst = false): ReadonlyArray<readonly [TrimmableKey, string]> => [
    ['relatedContext', 'related unchanged context'],
    ['commentHistory', 'comment history'],
    ['fileContents', 'changed file contents'],
    ...(recentFirst ? [RECENT_DIFF, PR_DIFF] : [PR_DIFF, RECENT_DIFF]),
    ['epicSeams', 'epic seam files and unreviewed commits'],
    ['epicCarriedFindings', 'unresolved findings from issue reviews'],
    ['declinedFindings', 'declined findings'],
    ['addressedFindings', 'findings addressed since the previous review'],
    ['originalTaskSpec', 'original PR objective'],
    ['epicPlan', 'epic plan and progress'],
    ['epicScopeIssues', 'epic review scope issue lists'],
    ['scopeExclusions', 'binding scope exclusions'],
    ['authorizedFollowups', 'authorized follow-up requests'],
    ['combinedCommentBody', 'review request'],
    ['instructions', 'additional review instructions'],
    ['reviewPromptOverride', 'review prompt override'],
];

/** Sections whose mere presence, even empty, adds fixed guidance to the prompt. */
const PRESENCE_KEYS: ReadonlySet<TrimmableKey> = new Set(['epicPlan', 'declinedFindings', 'addressedFindings', 'scopeExclusions']);

const MAX_FIT_ATTEMPTS = 4;

export interface ReviewPromptBudgetOptions {
    /**
     * Untrimmed diff shared by all reviewers. When supplied, whole files are
     * selected in review-priority order to fit this reviewer's budget and
     * `options.prDiff` is ignored.
     */
    preparedDiff?: PreparedPRDiff;
    /** Token estimator for the routed reviewer. Defaults to the most conservative profile. */
    estimator?: ReviewTokenEstimator;
    /**
     * Untrimmed diff of the changes since the previous review; when supplied, it
     * replaces `options.changesSinceReview` and is trimmed by whole files. Its
     * `fullyShownFiles` need not be repeated once the full diff is trimmed.
     */
    changesSinceReview?: ChangesSinceReviewBudgetInput;
}

export type { ChangesSinceReviewBudgetInput } from './reviewDiffSelection.js';

export interface ReviewPromptSectionTrim {
    section: string;
    originalTokens: number;
    keptTokens: number;
}

export interface ReviewPromptBudgetResult {
    prompt: string;
    /** Estimated tokens of the prompt plus the analysis runtime suffix. */
    estimatedTokens: number;
    truncatedSections: string[];
    trimmedSections: ReviewPromptSectionTrim[];
    /** Estimated tokens per section in the final prompt ('scaffold' is the fixed instructions). */
    sectionTokens: Record<string, number>;
    /**
     * The budget removed changes the prompt no longer shows anywhere, so the
     * review is partial. Not set when the full diff only skips files the
     * changes since the previous review show in full.
     */
    prDiffTruncated: boolean;
    /** Diff files with patch content that did not fit this reviewer's budget. */
    budgetOmittedFiles: string[];
    /** Diff files GitHub returned without patch content. */
    missingPatchFiles: string[];
    /** Diff files dropped by the diff size I/O guard. */
    ioGuardOmittedFiles: string[];
}

interface BudgetSelection extends Pick<ReviewPromptBudgetResult, 'trimmedSections' | 'prDiffTruncated' | 'budgetOmittedFiles' | 'sectionTokens'> {
    mutable: ReviewPromptOptions;
    trimmableRemaining: boolean;
}

interface SelectionInputs extends ReviewPromptBudgetOptions {
    options: ReviewPromptOptions;
    analysisPromptSuffix: string;
    estimator: ReviewTokenEstimator;
}

function selectWithinBudget(inputs: SelectionInputs, target: number, recentFirst: boolean): BudgetSelection {
    const order = trimOrder(recentFirst);
    const { options, analysisPromptSuffix, estimator, preparedDiff } = inputs;
    // Without a previous head the section is not rendered, so its prepared diff is ignored.
    const changesSinceReview = options.changesSinceReviewHead ? inputs.changesSinceReview : undefined;
    const mutable: ReviewPromptOptions = { ...options };
    if (preparedDiff) mutable.prDiff = assemblePRDiff(preparedDiff, new Set(preparedDiff.files.map(file => file.filename))).diff;
    if (changesSinceReview) mutable.changesSinceReview = assembleChangesSinceReview(changesSinceReview);

    const emptied: ReviewPromptOptions = { ...mutable };
    // An absent epic plan, declined or addressed findings list stays absent: emptying it would add its fixed guidance to the scaffold.
    for (const [key] of order) if (!PRESENCE_KEYS.has(key) || emptied[key] !== undefined) emptied[key] = '';
    const scaffoldTokens = estimator.estimate(`${buildReviewPrompt(emptied)}${analysisPromptSuffix}`, { cache: false });
    const wrappers = new Map<TrimmableKey, number>();
    const wrapperTokens = (key: TrimmableKey): number => {
        if (!wrappers.has(key)) {
            const withSection = estimator.estimate(`${buildReviewPrompt({ ...emptied, [key]: '.' })}${analysisPromptSuffix}`, { cache: false });
            wrappers.set(key, Math.max(0, withSection - scaffoldTokens) + SECTION_BOUNDARY_SLACK_TOKENS);
        }
        return wrappers.get(key)!;
    };
    const sectionCost = (key: TrimmableKey, value: string | undefined): number =>
        value ? wrapperTokens(key) + estimator.estimate(value) : 0;

    let total = scaffoldTokens;
    for (const [key] of order) total += sectionCost(key, mutable[key]);

    const trimmedSections: ReviewPromptSectionTrim[] = [];
    const diffTrimmer = new DiffSectionTrimmer(estimator, preparedDiff, changesSinceReview);
    // Dropping files from the changes since the previous review invalidates the full
    // diff's "shown in full above" notice for them. Select the full diff again within
    // the room it already had, so those files read as omitted and the total does not grow.
    const reselectStalePRDiff = (): void => {
        if (!diffTrimmer.prDiffStale || !mutable.prDiff) return;
        const prDiffCost = sectionCost('prDiff', mutable.prDiff);
        const revised = diffTrimmer.trim('prDiff', prDiffCost + Math.max(0, target - total) - wrapperTokens('prDiff'))!;
        total += sectionCost('prDiff', revised) - prDiffCost;
        mutable.prDiff = revised;
        const prDiffTrim = trimmedSections.find(trim => trim.section === 'PR diff');
        if (prDiffTrim) prDiffTrim.keptTokens = revised ? estimator.estimate(revised) : 0;
    };

    for (const [key, label] of order) {
        const current = mutable[key];
        if (total <= target || !current) continue;
        const currentCost = sectionCost(key, current);
        const allowance = currentCost - (total - target) - wrapperTokens(key);
        const next = diffTrimmer.trim(key, allowance)
            ?? trimReviewTextSection(key, { current, compact: key === 'epicScopeIssues' ? mutable.epicScopeIssuesCompact : undefined }, allowance, estimator);

        mutable[key] = next;
        total += sectionCost(key, next) - currentCost;
        trimmedSections.push({
            section: label,
            originalTokens: estimator.estimate(current),
            keptTokens: next ? estimator.estimate(next) : 0,
        });
        if (key === 'changesSinceReview') reselectStalePRDiff();
    }

    const sectionTokens: Record<string, number> = { scaffold: scaffoldTokens };
    for (const [key] of order) {
        if (mutable[key]) sectionTokens[key] = estimator.estimate(mutable[key]!);
    }
    const trimmableRemaining = order.some(([key]) => !!mutable[key] && mutable[key] !== PR_DIFF_TRUNCATION_MARKER && mutable[key] !== PR_DIFF_SHOWN_ELSEWHERE_MARKER);
    return {
        mutable,
        trimmedSections,
        // Partial only when trimming lost coverage: a full diff that merely skips files the
        // changes since the previous review show in full still covers every change.
        prDiffTruncated: trimmedSections.some(trim => trim.section === 'PR diff') && (!preparedDiff || diffTrimmer.budgetOmittedFiles.length > 0),
        budgetOmittedFiles: diffTrimmer.budgetOmittedFiles,
        sectionTokens,
        trimmableRemaining,
    };
}

/**
 * Fit the complete review request within the reviewer's input ceiling,
 * including any suffix appended by the analysis runtime. The output contract
 * is always preserved. Optional scout excerpts are reduced first, then
 * historical comments, changed-file copies, and the diff. Scope and request
 * text are protected until those bulk context sections are gone.
 *
 * Section costs are estimated additively; the assembled request is then
 * measured as a whole and, if boundary effects push it over, re-fitted to a
 * lower target. An over-limit request is never returned.
 *
 * @throws when the ceiling cannot hold the mandatory instruction scaffolding
 * even after every trimmable section is removed. The scaffolding is not
 * reducible, so the only alternatives are an explicit failure or an oversized
 * prompt whose substantive review inputs have all been discarded.
 */
export function buildReviewPromptWithinBudget(
    options: ReviewPromptOptions,
    maxContextTokens: number,
    analysisPromptSuffix = '',
    budgetOptions: ReviewPromptBudgetOptions = {},
): ReviewPromptBudgetResult {
    const estimator = budgetOptions.estimator ?? new ReviewTokenEstimator('generic-calibrated');
    const { preparedDiff, changesSinceReview } = budgetOptions;
    // Size context describes the whole change, so it is fixed before trimming.
    options = {
        ...options,
        diffStats: options.diffStats ?? preparedDiff?.stats,
        effectiveObjectiveWords: options.effectiveObjectiveWords ?? effectiveObjectiveWordCount(options),
    };
    let target = maxContextTokens;
    let estimatedTokens = 0;

    for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt += 1) {
        const selection = prioritizeUnreviewedFiles(preparedDiff?.subReviewFiles, options.changesSinceReviewHead ? changesSinceReview : undefined,
            recentFirst => selectWithinBudget({ options, analysisPromptSuffix, estimator, preparedDiff, changesSinceReview }, target, recentFirst));
        const prompt = buildReviewPrompt(selection.mutable);
        estimatedTokens = estimator.estimate(`${prompt}${analysisPromptSuffix}`, { cache: false });
        if (estimatedTokens <= maxContextTokens) {
            return {
                prompt,
                estimatedTokens,
                truncatedSections: selection.trimmedSections.map(trim => trim.section),
                trimmedSections: selection.trimmedSections,
                sectionTokens: selection.sectionTokens,
                prDiffTruncated: selection.prDiffTruncated,
                budgetOmittedFiles: selection.budgetOmittedFiles,
                missingPatchFiles: [...(preparedDiff?.missingPatchFiles ?? [])],
                ioGuardOmittedFiles: [...(preparedDiff?.ioGuardOmittedFiles ?? [])],
            };
        }
        // Every trimmable section is already gone: what remains is the
        // mandatory instruction scaffolding plus the runtime suffix.
        if (!selection.trimmableRemaining) break;
        target -= estimatedTokens - maxContextTokens + SECTION_BOUNDARY_SLACK_TOKENS * trimOrder().length;
    }

    // Returning the remaining prompt would hand the reviewer an oversized
    // request with the diff, objective, and review request stripped out.
    throw new Error(
        `PR review token budget too small: the mandatory review instructions need at least ${estimatedTokens} estimated tokens, `
        + `but the configured input ceiling is ${maxContextTokens}. Raise the Review context budget percentage or remove the legacy token cap.`,
    );
}
