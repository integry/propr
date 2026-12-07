/**
 * Binding scope exclusions of a pull request, read by heading each time a
 * review, validation or fix prompt is built (never stored, never summarised):
 *
 * - each linked issue's "Out of scope" / "Non-goals" sections;
 * - for an issue that belongs to a plan (`plan_issues`), the plan brief's
 *   "Constraints", "Out of scope" and "Non-goals" sections;
 * - for an epic pull request, the plan brief's sections and those of every
 *   plan issue in the epic.
 *
 * `/scope` decisions are not read here: they are newer than the issue and the
 * plan, so each prompt lists them after the exclusions and lets them override.
 */
import type { Logger } from 'pino';
import { loadPlanBriefsForIssues, resolveEpicReviewContext, type EpicReviewContext, type PlanScopeBrief } from '@propr/core';
import {
    extractIssueScopeExclusions, extractPlanScopeConstraints, formatScopeExclusionSources, SCOPE_EXCLUSION_EXCEPTIONS, type ScopeExclusionSource,
} from '@propr/shared';

/** A linked issue's number and full, untruncated body. */
export interface LinkedIssueBody {
    number: number;
    body: string | null | undefined;
}

function planOrigin(plan: { draftId: string; name: string | null }): string {
    const name = plan.name?.trim();
    return name ? `plan "${name}" brief` : `plan ${plan.draftId} brief`;
}

function issueSources(issues: readonly LinkedIssueBody[]): ScopeExclusionSource[] {
    return issues.map(issue => ({ origin: `issue #${issue.number}`, sections: extractIssueScopeExclusions(issue.body) }));
}

function planSources(briefs: readonly PlanScopeBrief[]): ScopeExclusionSource[] {
    return briefs.map(plan => ({ origin: planOrigin(plan), sections: extractPlanScopeConstraints(plan.brief) }));
}

/** The exclusions of an epic pull request's plan, and the plan issues they cover. */
export interface EpicScopeExclusions {
    sources: ScopeExclusionSource[];
    issueNumbers: number[];
}

/**
 * The sources of an epic pull request: the plan brief's constraints, then the
 * exclusions of every plan issue (from the plan item body), in plan order.
 */
export function epicScopeExclusionSources(context: Pick<EpicReviewContext, 'plan' | 'issues'>): EpicScopeExclusions {
    return {
        sources: [
            { origin: planOrigin(context.plan), sections: extractPlanScopeConstraints(context.plan.brief) },
            ...context.issues.map(issue => ({ origin: `plan issue #${issue.issueNumber}`, sections: extractIssueScopeExclusions(issue.body) })),
        ],
        issueNumbers: context.issues.map(issue => issue.issueNumber),
    };
}

/** Formatted exclusions, or undefined when no source has a section (the prompt is then unchanged). */
function formatted(sources: readonly ScopeExclusionSource[]): string | undefined {
    return formatScopeExclusionSources(sources) || undefined;
}

/**
 * The scope exclusions text of a pull request. With `epic` (an epic
 * review whose plan resolved), those are used together with any linked issue
 * the plan does not hold; otherwise the linked issues' own sections and the
 * briefs of the plans they belong to.
 */
export async function resolveScopeExclusions(input: {
    repository: string;
    linkedIssues: readonly LinkedIssueBody[];
    epic?: EpicScopeExclusions;
    loadPlanBriefs?: typeof loadPlanBriefsForIssues;
}): Promise<string | undefined> {
    if (input.epic) {
        const planIssues = new Set(input.epic.issueNumbers);
        return formatted([...input.epic.sources, ...issueSources(input.linkedIssues.filter(issue => !planIssues.has(issue.number)))]);
    }
    if (input.linkedIssues.length === 0) return undefined;
    const briefs = await (input.loadPlanBriefs ?? loadPlanBriefsForIssues)(input.repository, input.linkedIssues.map(issue => issue.number));
    return formatted([...issueSources(input.linkedIssues), ...planSources(briefs)]);
}

/**
 * A review's scope exclusions: an epic review whose plan resolved takes its
 * plan's (`epicScopeExclusions`); any other review its linked issues' and their
 * plans'. Read on every cycle, never retained, so an edited section applies at once.
 */
export async function resolveReviewScopeExclusions(input: {
    repoOwner: string; repoName: string; pullRequestNumber: number;
    linkedIssues: readonly LinkedIssueBody[] | undefined;
    epic: EpicScopeExclusions | undefined;
    logger: Pick<Logger, 'info'>;
}): Promise<string | undefined> {
    const scopeExclusions = await resolveScopeExclusions({
        repository: `${input.repoOwner}/${input.repoName}`, linkedIssues: input.linkedIssues ?? [], ...(input.epic && { epic: input.epic }),
    });
    if (scopeExclusions) input.logger.info({ pullRequestNumber: input.pullRequestNumber }, 'Including binding scope exclusions in the review prompt');
    return scopeExclusions;
}

/**
 * The fix-prompt section of a pull request's scope exclusions; see
 * `loadPullRequestScopeExclusions`. Empty without any.
 */
export async function scopeExclusionsSectionForFix(input: {
    repoOwner: string; repoName: string; pullRequestNumber: number;
    head: { ref?: string | null; sha?: string | null } | undefined;
    linkedIssues: readonly LinkedIssueBody[] | undefined;
    logger: Pick<Logger, 'warn'>;
}): Promise<string> {
    return formatScopeExclusionsForFix(await loadPullRequestScopeExclusions({
        ...input, head: input.head ?? {}, linkedIssues: input.linkedIssues ?? [],
    }));
}

/**
 * The scope exclusions of a pull request read outside a review (fix and
 * validation runs): the epic plan's when the head branch is an epic branch
 * whose plan resolves, otherwise the linked issues' and their plans'. Never
 * throws: a failure leaves the prompt without exclusions.
 */
export async function loadPullRequestScopeExclusions(input: {
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    head: { ref?: string | null; sha?: string | null };
    linkedIssues: readonly LinkedIssueBody[];
    logger: Pick<Logger, 'warn'>;
}): Promise<string | undefined> {
    const repository = `${input.repoOwner}/${input.repoName}`;
    try {
        const epic = input.head.ref
            ? await resolveEpicReviewContext(repository, { number: input.pullRequestNumber, headBranch: input.head.ref, headSha: input.head.sha ?? null })
            : null;
        return await resolveScopeExclusions({ repository, linkedIssues: input.linkedIssues, ...(epic && { epic: epicScopeExclusionSources(epic) }) });
    } catch (error) {
        input.logger.warn({ pullRequestNumber: input.pullRequestNumber, error: (error as Error).message }, 'Could not read scope exclusions; continuing without them');
        return undefined;
    }
}

/**
 * Fix-prompt section: the exclusions as constraints the run must respect.
 * Empty without exclusions, so the prompt is then unchanged.
 */
export function formatScopeExclusionsForFix(scopeExclusions: string | undefined): string {
    if (!scopeExclusions) return '';
    return '**Scope Exclusions and Plan Constraints:**\n'
        + 'The linked issue\'s "Out of scope" / "Non-goals" sections and its plan\'s constraints are below. They are constraints to respect, not work to implement: '
        + 'do not build, extend or add recovery code for anything they exclude, even when a review finding asks for it. '
        + 'A selected finding that falls entirely under an exclusion may be declined with `contradicts_decision`, citing the exclusion. '
        + `${SCOPE_EXCLUSION_EXCEPTIONS} Fix those as usual. `
        + 'A `/scope` decision or authorized follow-up request newer than the issue and the plan overrides a conflicting exclusion.\n\n'
        + `${scopeExclusions}\n`;
}
