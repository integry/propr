/**
 * The text of a CI-failure comment: its title, instruction and each check's
 * details and evidence, with a dependency line in the section of a failed job
 * that needs other failed jobs of the same workflow run.
 */
import type { CiFailureAnnotation, CiFailureEvidence, CiFailureFollowupRequest } from './ciFailureFollowup.js';

const MAX_EXCERPT_LENGTH = 1800;

const DEPENDENCY_LINE_PREFIX = 'Depends on the failed job(s): ';
const DEPENDENCY_LINE_SUFFIX = '. It may have failed only because they did; check them first.';

export interface ReportedCheck {
    evidence: CiFailureEvidence;
    excerpt: string | undefined;
    /** The failed jobs of the same run this job needs, as reported; no line when empty. */
    dependsOn?: readonly string[];
}

/** The line a failed job's section carries when it needs jobs that failed in the same run. */
export function buildDependencyLine(dependsOn: readonly string[]): string {
    return `${DEPENDENCY_LINE_PREFIX}${dependsOn.map(formatJobName).join(', ')}${DEPENDENCY_LINE_SUFFIX}`;
}

/** GitHub rejects comment bodies above 65,536 characters; some room is left for later edits. */
const MAX_COMMENT_LENGTH = 60_000;
const OMITTED_EXCERPT = 'Output omitted to keep this comment short; open the run above.';

/** Renders the checks, omitting output from the last ones until the comment fits GitHub's limit. */
export function renderWithinCommentLimit<T extends ReportedCheck>(checks: readonly T[], render: (checks: T[]) => string): string {
    const fitted = [...checks];
    let body = render(fitted);
    for (let index = fitted.length - 1; index >= 0 && body.length > MAX_COMMENT_LENGTH; index -= 1) {
        fitted[index] = { ...fitted[index], excerpt: OMITTED_EXCERPT };
        body = render(fitted);
    }
    return body;
}

/** How many of the first checks fit in one comment when their output may be omitted. */
export function countChecksWithinCommentLimit<T extends ReportedCheck>(checks: readonly T[], render: (checks: T[]) => string): number {
    const bare = checks.map(check => ({ ...check, excerpt: OMITTED_EXCERPT }));
    let fitting = 0;
    let tooMany = checks.length + 1;
    while (tooMany - fitting > 1) {
        const count = Math.floor((fitting + tooMany) / 2);
        if (render(bare.slice(0, count)).length <= MAX_COMMENT_LENGTH) fitting = count;
        else tooMany = count;
    }
    return fitting;
}

function formatJobName(name: string): string {
    return `\`${escapeInlineCode(name)}\``;
}

/** Title, instruction and each check's section; the commit follows the first check's result. */
export function buildCommentContent(request: Pick<CiFailureFollowupRequest, 'owner' | 'repo'>, checks: ReportedCheck[]): string[] {
    const { sha } = checks[0].evidence;
    const commitUrl = `https://github.com/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.repo)}/commit/${encodeURIComponent(sha)}`;
    const commitLine = `- Commit: [\`${sha.slice(0, 12)}\`](${commitUrl}) (\`${escapeInlineCode(sha)}\`)`;
    const [first, ...others] = checks;
    const [checkLine, resultLine, ...evidenceLines] = buildCheckSection(first);
    return [
        `CI failed: ${checks.map(check => checkTitle(check.evidence)).join(', ')}`,
        '',
        checks.length === 1 ? 'Please investigate and fix this CI failure.' : 'Please investigate and fix these CI failures.',
        '',
        checkLine,
        resultLine,
        commitLine,
        ...evidenceLines,
        ...others.flatMap(check => ['', '---', '', ...buildCheckSection(check)]),
    ];
}

export function checkTitle(evidence: Pick<CiFailureEvidence, 'name'>): string {
    return `**${escapeInlineMarkdown(evidence.name)}**`;
}

/**
 * One check's details, dependency line and evidence; the commit is shared by
 * every check of a comment and follows the first check's result.
 */
export function buildCheckSection({ evidence, excerpt: failureExcerpt, dependsOn = [] }: ReportedCheck): string[] {
    const excerpt = truncate(failureExcerpt?.trim() || evidence.fallbackExcerpt?.trim() || 'No failure output was provided by the CI service.');
    return [
        `- Check: \`${escapeInlineCode(evidence.name)}\``,
        `- Result: \`${escapeInlineCode(evidence.state)}\``,
        `- Run: [View CI failure](${evidence.url})`,
        '',
        ...(dependsOn.length > 0 ? [buildDependencyLine(dependsOn), ''] : []),
        '**Failure evidence**',
        ...excerpt.split('\n').map(line => `> ${line || ' '}`),
    ];
}

export function buildAnnotationExcerpt(annotations: CiFailureAnnotation[]): string | undefined {
    const usefulAnnotations = [...annotations]
        .sort((left, right) => annotationPriority(left) - annotationPriority(right))
        .filter(annotation => annotation.message || annotation.title || annotation.raw_details)
        .slice(0, 3);
    if (usefulAnnotations.length === 0) return undefined;

    return truncate(usefulAnnotations.map(annotation => {
        const location = annotation.path
            ? `${annotation.path}${formatAnnotationLines(annotation.start_line, annotation.end_line)}`
            : '';
        return joinUsefulText([
            joinUsefulText([location, annotation.title], ' — '),
            annotation.message,
            annotation.raw_details,
        ]);
    }).filter(Boolean).join('\n\n'));
}

function annotationPriority(annotation: CiFailureAnnotation): number {
    if (annotation.annotation_level === 'failure') return 0;
    if (annotation.annotation_level === 'warning') return 1;
    return 2;
}

function formatAnnotationLines(startLine?: number | null, endLine?: number | null): string {
    if (startLine == null) return '';
    return endLine != null && endLine !== startLine ? `:${startLine}-${endLine}` : `:${startLine}`;
}

export function joinUsefulText(values: Array<string | null | undefined>, separator = '\n'): string {
    return values.map(value => value?.trim()).filter((value): value is string => Boolean(value)).join(separator);
}

function truncate(value: string): string {
    if (value.length <= MAX_EXCERPT_LENGTH) return value;
    return `${value.slice(0, MAX_EXCERPT_LENGTH - 1).trimEnd()}…`;
}

function escapeInlineCode(value: string): string {
    return value.replace(/([\\`])/gu, '\\$1');
}

function escapeInlineMarkdown(value: string): string {
    return value.replace(/([\\*_`[\]])/gu, '\\$1');
}
