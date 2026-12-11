import type { PostExecutionContext, ReadyPostExecutionState } from './prCommentPostExecution.js';
import type { HandoffOctokit } from './followupHandoffResumeTypes.js';

type Instruction = { body: string };
type IntegrationTarget = { owner: string; repo: string; pullNumber: number; baseRef?: string | null; expectedHead?: string | null };
const sha = /^[a-f0-9]{40}$/i;

/** Detect affirmative integration instructions, not quoted examples, arbitrary "merge" mentions or requests to merge the PR into main. */
export function requestsBaseIntegration(comments: readonly Instruction[], baseRef?: string | null): boolean {
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const base = `(?:the (?:PR |pull request )?base(?: branch)?${baseRef ? `|(?:origin/)?${escape(baseRef)}` : ''})`;
    const merge = new RegExp(`^merge\\s+(?:(?:the\\s+)?(?:latest\\s+)?(?:changes\\s+)?from\\s+)?${base}(?=\\s|[.,;!?]|$)`, 'i');
    const rebase = new RegExp(`^rebase\\s+(?:(?:(?:this|the)\\s+)?(?:PR|branch|pull request)\\s+)?(?:on(?:to)?|against)\\s+${base}(?=\\s|[.,;!?]|$)`, 'i');
    const conflictsWithBase = new RegExp(`^(?:resolve|fix)\\s+(?:(?:the|any|all)\\s+)*(?:(?:merge conflicts|conflicts(?=\\s*(?:$|[.!?])|\\s+(?:with|against)\\s+${base}(?=\\s|[.,;!?]|$))))(?=\\s|[.,;!?]|$)`, 'i');
    return comments.some(({ body }) => {
        let fence = '';
        return body.split(/\r?\n/).some(line => {
            const delimiter = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
            if (delimiter) { if (!fence) fence = delimiter; else if (delimiter.startsWith(fence)) fence = ''; return false; }
            if (fence || /^(?:\s*>| {4}|\t)/.test(line)) return false;
            const instruction = line.trim().replace(/^(?:[-*]\s+|\d+[.)]\s+)?(?:@[\w-]+(?:\[bot\])?[:,]?\s+)?(?:(?:can|could|would) you\s+)?(?:please\s+)?/i, '').replaceAll('`', '');
            return merge.test(instruction) || rebase.test(instruction) || conflictsWithBase.test(instruction);
        });
    });
}

export class UnverifiedFollowupBaseError extends Error { override name = 'UnverifiedFollowupBaseError'; }

interface PrBinding { base?: { ref?: string; sha?: string }; head?: { sha?: string }; mergeable?: boolean | null; mergeable_state?: string }
function expectedBinding(pr: PrBinding, target: IntegrationTarget): pr is PrBinding & { base: { ref: string; sha: string }; head: { sha: string } } {
    return !!(pr.base?.ref && pr.base?.sha && sha.test(pr.base.sha) && pr.head?.sha && sha.test(pr.head.sha)
        && pr.head.sha === target.expectedHead && (!target.baseRef || pr.base.ref === target.baseRef));
}

export function verifyPublishedIntegration(state: ReadyPostExecutionState, context: PostExecutionContext, commit: { commitHash?: string } | null | undefined) {
    return assertFollowupBaseIntegrated(state.octokit, state.unprocessedComments, {
        owner: context.repoOwner, repo: context.repoName, pullNumber: context.pullRequestNumber, baseRef: context.publication.baseRef,
        expectedHead: commit?.commitHash ?? context.publication.headSha,
    });
}

const remediation = 'Use the dedicated /merge command to merge the base into the PR branch.';

/** Compare commit identities, never file contents or the agent's account of its work. */
export async function assertFollowupBaseIntegrated(github: Pick<HandoffOctokit, 'request'>, comments: readonly Instruction[], target: IntegrationTarget): Promise<void> {
    if (!requestsBaseIntegration(comments, target.baseRef)) return;
    const { owner, repo, pullNumber: pull_number } = target;
    const read = async () => (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number })).data as PrBinding;
    const failure = (reason: string) => new UnverifiedFollowupBaseError(`Follow-up base integration not verified for PR #${pull_number}: ${reason}. ${remediation}`);
    const pr = await read();
    if (!expectedBinding(pr, target)) {
        throw failure('the live base or head differs from the publication being verified');
    }
    const base = pr.base.sha, head = pr.head.sha;
    const conflicts = (value: PrBinding) => value.mergeable === false || value.mergeable_state === 'dirty';
    if (conflicts(pr)) throw failure('GitHub still reports merge conflicts');
    const { data } = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', { owner, repo, basehead: `${base}...${head}`, per_page: 1 });
    const comparison = data as { status?: string; behind_by?: number };
    if (!['ahead', 'identical'].includes(comparison.status ?? '') || comparison.behind_by !== 0) {
        throw failure(`the published head does not contain base commit ${base.slice(0, 12)}`);
    }
    // A force-push, retarget or base advance during the compare invalidates the proof.
    const now = await read();
    if (now.base?.sha !== base || now.base.ref !== pr.base?.ref || now.head?.sha !== head || conflicts(now)) {
        throw failure('the branch comparison is no longer current or GitHub reports conflicts');
    }
}
