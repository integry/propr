import type { EpicCoverage, PassingIssueReview } from './epicCoverageGit.js';

export interface OmittedCoverage {
    /** Counts below overlap when a file needed more than one passing subreview. */
    covered: number;
    reviews: Array<PassingIssueReview & { files: number }>;
    uncovered: string[];
}

export function classifyOmittedCoverage(omitted: readonly string[], proven?: EpicCoverage): OmittedCoverage | undefined {
    if (!proven?.size || !omitted.length) return;
    const refs = new Map<number, PassingIssueReview & { files: number }>();
    const uncovered: string[] = [];
    let covered = 0;
    for (const name of new Set(omitted)) {
        const reviews = proven.get(name);
        if (!reviews?.length) { uncovered.push(name); continue; }
        covered++;
        for (const r of reviews) refs.set(r.pr, { ...r, files: 1 + (refs.get(r.pr)?.files ?? 0) });
    }
    return { covered, reviews: [...refs.values()].sort((a, b) => a.pr - b.pr), uncovered };
}

/** The sole bridge from immutable-head evidence to the usual partial-review flag. */
export function assessOmissions(prompt: {
    missingPatchFiles: readonly string[]; ioGuardOmittedFiles: readonly string[];
    budgetOmittedFiles: readonly string[]; prDiffTruncated?: boolean;
}, proven?: EpicCoverage) {
    const omitted = [...prompt.missingPatchFiles, ...prompt.ioGuardOmittedFiles, ...prompt.budgetOmittedFiles];
    const coverage = classifyOmittedCoverage(omitted, proven);
    // Without whole-file accounting, no proof can cover arbitrary diff ranges.
    const rawTruncation = !!prompt.prDiffTruncated && !prompt.budgetOmittedFiles.length;
    const remaining = coverage?.uncovered ?? omitted;
    return { coverage, remaining, truncated: coverage ? rawTruncation : !!prompt.prDiffTruncated,
        isPartial: rawTruncation || remaining.length > 0 };
}
