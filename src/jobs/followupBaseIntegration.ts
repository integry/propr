import type { PostExecutionContext, ReadyPostExecutionState } from './prCommentPostExecution.js';
import type { HandoffOctokit } from './followupHandoffResumeTypes.js';

type Instruction = { body: string };
interface IntegrationTarget {
    owner: string;
    repo: string;
    pullNumber: number | null;
    headRef?: string | null;
    baseRef?: string | null;
    discussionBaseRef?: string | null;
    expectedHead?: string | null;
}
const sha = /^[a-f0-9]{40}$/i;

/** Only strip request prefixes and an affirmative first clause, never search arbitrary prose for a verb. */
function integrationInstruction(line: string): string {
    return line.trim().replace(/\s+/g, ' ')
        .replace(/^(?:[-*] |\d+[.)] )?(?:@[\w-]+(?:\[bot\])?[:,]? )?(?:(?:hi|hey|hello),? )?(?:also,? )?(?:(?:can|could|would) you )?(?:please )?/i, '')
        .replace(/^(?:resolve|fix) (?:(?:the|any|all) )*(?:merge )?conflicts,? (?:and(?: then)?|then) (?:please )?(?=merge |rebase )/i, '')
        // Markdown on a branch name is fine; a quoted command is not an instruction.
        .replace(/ `([^`\s]+)`/g, ' $1');
}

/** Detect affirmative integration instructions, not quoted examples, arbitrary "merge" mentions or requests to merge the PR into main. */
export function requestsBaseIntegration(comments: readonly Instruction[], baseRef?: string | null): boolean {
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // When recovery has no reservation, its destination base is unknown. A
    // branch path or an explicit branch/destination still signals a merge.
    const named = baseRef ? `(?:origin/)?${escape(baseRef)}` : String.raw`(?:[\w.-]+/)+[\w.-]+|[\w.-]+(?= (?:branch|into|in|to)\b)`;
    // A space alone is not a boundary: "merge main menu" edits the UI, not Git.
    const destination = String.raw`(?:into|in|to) (?:this|the) (?:PR|pull request|branch)\b`;
    const nextAction = String.raw`(?:and(?: then)?|then) (?:resolve|fix|rebase)\b`;
    const base = `(?:(?:the )?(?:PR |pull request )?base|${named})(?: branch)?(?=$|[.,;!?](?: |$)| ${destination}| ${nextAction})`;
    const merge = new RegExp(`^(?:merge (?:in )?|sync with )(?:the )?(?:latest )?(?:(?:changes? )?from )?${base}`, 'i');
    const rebase = new RegExp(`^rebase (?:it |(?:(?:this|the) )?(?:PR|branch|pull request) )?(?:on(?:to| top of)?|against) (?:the )?(?:latest )?${base}`, 'i');
    const conflictsWithBase = new RegExp(`^(?:resolve|fix) (?:(?:the|any|all) )*(?:merge conflicts\\b|conflicts(?=$|[.!?]| (?:with|against) ${base}))`, 'i');
    return comments.some(({ body }) => {
        let fence = '';
        return body.split(/\r?\n/).some(line => {
            const delimiter = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
            if (delimiter) { if (!fence) fence = delimiter; else if (delimiter.startsWith(fence)) fence = ''; return false; }
            if (fence || /^(?:\s*>| {4}|\t)/.test(line)) return false;
            const instruction = integrationInstruction(line);
            return merge.test(instruction) || rebase.test(instruction) || conflictsWithBase.test(instruction);
        });
    });
}

export class UnverifiedFollowupBaseError extends Error { override name = 'UnverifiedFollowupBaseError'; }

interface PrBinding { base?: { ref?: string; sha?: string }; head?: { ref?: string; sha?: string }; mergeable?: boolean | null; mergeable_state?: string }
function expectedBinding(pr: PrBinding, target: IntegrationTarget): pr is PrBinding & { base: { ref: string; sha: string }; head: { sha: string } } {
    return !!(pr.base?.ref && pr.base?.sha && sha.test(pr.base.sha) && pr.head?.sha && sha.test(pr.head.sha)
        && pr.head.sha === target.expectedHead && (!target.baseRef || pr.base.ref === target.baseRef)
        && (!target.headRef || pr.head.ref === target.headRef));
}

export function verifyPublishedIntegration(state: ReadyPostExecutionState, context: PostExecutionContext, commit: { commitHash?: string } | null | undefined) {
    // A fork can switch destinations during push. Read the mapping *after* publication;
    // the original PR remains the discussion and completion-comment destination.
    const { continuation } = context.publication;
    return assertFollowupBaseIntegrated(state.octokit, state.unprocessedComments, {
        owner: context.repoOwner, repo: context.repoName,
        pullNumber: continuation ? continuation.continuation_pr : context.pullRequestNumber,
        baseRef: continuation?.base_branch ?? context.publication.baseRef, headRef: continuation?.branch_name,
        discussionBaseRef: context.publication.baseRef,
        expectedHead: commit?.commitHash ?? context.publication.headSha,
    });
}

const remediation = 'Use the dedicated /merge command to merge the base into the PR branch.';

/** Compare commit identities, never file contents or the agent's account of its work. */
export async function assertFollowupBaseIntegrated(github: Pick<HandoffOctokit, 'request'>, comments: readonly Instruction[], target: IntegrationTarget): Promise<void> {
    if (!requestsBaseIntegration(comments, target.baseRef)) {
        // A retargeted source can name a different base. Silently treating that
        // request as unrelated (or proving the other base) would be misleading.
        if (target.discussionBaseRef && target.discussionBaseRef !== target.baseRef && requestsBaseIntegration(comments, target.discussionBaseRef)) {
            throw new UnverifiedFollowupBaseError(`The requested source base differs from the continuation base. ${remediation}`);
        }
        return;
    }
    const { owner, repo, pullNumber: pull_number } = target;
    if (!pull_number) throw new UnverifiedFollowupBaseError(`The continuation PR is not published. ${remediation}`);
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
    if (!expectedBinding(now, target) || now.base.sha !== base || now.base.ref !== pr.base.ref || conflicts(now)) {
        throw failure('the branch comparison is no longer current or GitHub reports conflicts');
    }
}
