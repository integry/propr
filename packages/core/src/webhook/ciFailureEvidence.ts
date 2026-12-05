import type { CheckRunEvent } from '@octokit/webhooks-types';
import { joinUsefulText } from './ciFailureCommentText.js';
import { isActedCheckRunAction, isFailureStatusState } from './webhookEventGates.js';

const FAILING_CHECK_RUN_CONCLUSIONS = new Set([
    'action_required',
    'failure',
    'startup_failure',
    'timed_out',
]);

export interface CiFailureEvidence {
    kind: 'check_run' | 'status';
    name: string;
    state: string;
    sha: string;
    url: string;
    source: string;
    fallbackExcerpt?: string;
    checkRunId?: number;
    annotationsCount?: number;
}

interface StatusFailurePayload {
    sha: string;
    state: string;
    context?: string;
    description?: string | null;
    target_url?: string | null;
    repository: { full_name: string };
}

export function isFailingCheckRunConclusion(conclusion: string | null | undefined): boolean {
    return conclusion != null && FAILING_CHECK_RUN_CONCLUSIONS.has(conclusion.toLowerCase());
}

export function extractCheckRunFailure(payload: CheckRunEvent): CiFailureEvidence | null {
    if (!isActedCheckRunAction(payload.action) || !isFailingCheckRunConclusion(payload.check_run.conclusion)) return null;

    const [owner, repo] = payload.repository.full_name.split('/');
    return buildCheckRunEvidence(owner, repo, payload.check_run);
}

/** The fields a check run has both in a check_run payload and in GitHub's check-run listings. */
export interface FailedCheckRunFields {
    id: number;
    name: string;
    head_sha: string;
    conclusion: string | null;
    details_url?: string | null;
    html_url?: string | null;
    output?: { title?: string | null; summary?: string | null; text?: string | null; annotations_count?: number } | null;
}

/** The same identity (`source`) for a check run however it was learned of, so every path shares one dedupe key. */
export function buildCheckRunEvidence(owner: string, repo: string, run: FailedCheckRunFields): CiFailureEvidence {
    const { output } = run;
    return {
        kind: 'check_run',
        name: run.name || 'Unnamed check run',
        state: run.conclusion as string,
        sha: run.head_sha,
        url: run.details_url || run.html_url || `https://github.com/${owner}/${repo}/commit/${run.head_sha}`,
        source: `check-run:${run.name || run.id}`,
        fallbackExcerpt: joinUsefulText([output?.title, output?.summary, output?.text]) || undefined,
        checkRunId: run.id,
        annotationsCount: output?.annotations_count,
    };
}

export function extractStatusFailure(payload: StatusFailurePayload): CiFailureEvidence | null {
    if (!isFailureStatusState(payload.state)) return null;
    const state = payload.state.toLowerCase();

    const context = payload.context?.trim() || 'Commit status';
    return {
        kind: 'status',
        name: context,
        state,
        sha: payload.sha,
        url: payload.target_url || `https://github.com/${payload.repository.full_name}/commit/${payload.sha}`,
        source: `status:${context}`,
        fallbackExcerpt: payload.description?.trim() || undefined,
    };
}
