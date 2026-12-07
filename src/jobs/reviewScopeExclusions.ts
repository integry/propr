/**
 * Binding scope exclusions of a pull request, read by heading each time a
 * review, validation or fix prompt is built (never stored, never summarised):
 *
 * - each linked issue's "Out of scope" / "Non-goals" sections;
 * - for an issue that belongs to a plan (`plan_issues`), the plan brief's
 *   "Constraints", "Out of scope" and "Non-goals" sections;
 * - for an epic pull request, the plan brief's sections and those of every
 *   plan issue in the epic, read from the issue's current body.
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

/**
 * An epic pull request's plan: the brief's constraints, and every plan issue
 * with the body the plan item holds (its snapshot when the plan was written).
 * The snapshot is only a fallback: the issue's current body is read each time
 * a prompt is built (see `resolveScopeExclusions`).
 */
export interface EpicScopeExclusions {
    plan: ScopeExclusionSource;
    issues: Array<{ number: number; planItemBody: string }>;
}

/** The epic plan of a pull request, in plan order. */
export function epicScopeExclusionSources(context: Pick<EpicReviewContext, 'plan' | 'issues'>): EpicScopeExclusions {
    return {
        plan: { origin: planOrigin(context.plan), sections: extractPlanScopeConstraints(context.plan.brief) },
        issues: context.issues.map(issue => ({ number: issue.issueNumber, planItemBody: issue.body })),
    };
}

/**
 * Reads one issue's current body from GitHub: `{ body }` (null for an issue
 * without one), or undefined when it could not be read.
 */
export type IssueBodyReader = (issueNumber: number) => Promise<{ body: string | null | undefined } | undefined>;

/** The single GitHub route an {@link IssueBodyReader} needs. */
export interface IssueBodyGitHub {
    request(route: 'GET /repos/{owner}/{repo}/issues/{issue_number}', params: { owner: string; repo: string; issue_number: number }): Promise<{ data: { body?: string | null } }>;
}

/** An {@link IssueBodyReader} over GitHub; a failed read is logged and yields undefined. */
export function githubIssueBodyReader(github: IssueBodyGitHub, ref: { repoOwner: string; repoName: string; pullRequestNumber: number }, logger: Pick<Logger, 'warn'>): IssueBodyReader {
    return async issueNumber => {
        try {
            const { data } = await github.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner: ref.repoOwner, repo: ref.repoName, issue_number: issueNumber });
            return { body: data.body ?? null };
        } catch (error) {
            logger.warn({ pullRequestNumber: ref.pullRequestNumber, issueNumber, error: (error as Error).message },
                'Could not read a plan issue\'s current body for its scope exclusions; using the plan item body');
            return undefined;
        }
    };
}

/**
 * The current body of every epic plan issue: a linked issue's body already
 * fetched for this prompt, else the body read from GitHub now, else (only when
 * that read fails, or no reader is given) the plan item's body.
 */
async function currentPlanIssueSources(epic: EpicScopeExclusions, linkedIssues: readonly LinkedIssueBody[], readIssueBody: IssueBodyReader | undefined): Promise<ScopeExclusionSource[]> {
    const fetched = new Map(linkedIssues.map(issue => [issue.number, issue.body]));
    return Promise.all(epic.issues.map(async issue => {
        const current = fetched.has(issue.number) ? { body: fetched.get(issue.number) } : await readIssueBody?.(issue.number);
        return { origin: `plan issue #${issue.number}`, sections: extractIssueScopeExclusions(current ? current.body : issue.planItemBody) };
    }));
}

/** Formatted exclusions, or undefined when no source has a section (the prompt is then unchanged). */
function formatted(sources: readonly ScopeExclusionSource[]): string | undefined {
    return formatScopeExclusionSources(sources) || undefined;
}

/**
 * The scope exclusions text of a pull request. With `epic` (an epic
 * review whose plan resolved), the plan brief's constraints and the current
 * exclusions of every plan issue, together with any linked issue the plan does
 * not hold; otherwise the linked issues' own sections and the briefs of the
 * plans they belong to.
 */
export async function resolveScopeExclusions(input: {
    repository: string;
    linkedIssues: readonly LinkedIssueBody[];
    epic?: EpicScopeExclusions;
    /** Reads a plan issue's current body; an epic review passes one so a plan issue edited after publication applies. */
    readIssueBody?: IssueBodyReader;
    loadPlanBriefs?: typeof loadPlanBriefsForIssues;
}): Promise<string | undefined> {
    if (input.epic) {
        const planIssues = new Set(input.epic.issues.map(issue => issue.number));
        return formatted([
            input.epic.plan,
            ...await currentPlanIssueSources(input.epic, input.linkedIssues, input.readIssueBody),
            ...issueSources(input.linkedIssues.filter(issue => !planIssues.has(issue.number))),
        ]);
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
    /** Reads the epic plan issues' current bodies. */
    github: IssueBodyGitHub;
    logger: Pick<Logger, 'info' | 'warn'>;
}): Promise<string | undefined> {
    const scopeExclusions = await resolveScopeExclusions({
        repository: `${input.repoOwner}/${input.repoName}`, linkedIssues: input.linkedIssues ?? [], ...(input.epic && { epic: input.epic }),
        readIssueBody: githubIssueBodyReader(input.github, input, input.logger),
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
    github: IssueBodyGitHub;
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
    /** Reads the epic plan issues' current bodies. */
    github: IssueBodyGitHub;
    logger: Pick<Logger, 'warn'>;
}): Promise<string | undefined> {
    const repository = `${input.repoOwner}/${input.repoName}`;
    try {
        const epic = input.head.ref
            ? await resolveEpicReviewContext(repository, { number: input.pullRequestNumber, headBranch: input.head.ref, headSha: input.head.sha ?? null })
            : null;
        return await resolveScopeExclusions({
            repository, linkedIssues: input.linkedIssues, ...(epic && { epic: epicScopeExclusionSources(epic) }),
            readIssueBody: githubIssueBodyReader(input.github, input, input.logger),
        });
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
