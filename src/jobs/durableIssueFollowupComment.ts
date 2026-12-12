import type { Job } from 'bullmq';
import type { IssueJobData } from '@propr/core';

const githubCommentIO = {
    async read(target: { owner: string; repo: string; issue_number: number }, marker: string): Promise<number | undefined> {
        const { getAuthenticatedOctokit, detectVerifiedBotUsername } = await import('@propr/core');
        const octokit = await getAuthenticatedOctokit();
        const bot = (await detectVerifiedBotUsername()).toLowerCase();
        const comments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, per_page: 100 });
        // GitHub may normalize the comment text or line endings. Only our
        // final marker is proof: another follow-up can quote earlier markers.
        return comments.find(comment => comment.user?.login?.toLowerCase() === bot
            && comment.body?.trimEnd().split(/\r\n?|\n/).at(-1) === marker)?.id;
    },
    async post(target: { owner: string; repo: string; issue_number: number }, body: string): Promise<number> {
        const { getAuthenticatedOctokit } = await import('@propr/core');
        const octokit = await getAuthenticatedOctokit();
        return (await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, body })).data.id;
    },
};

function validCommentId(id: number | undefined): boolean {
    return id !== undefined && Number.isSafeInteger(id) && id > 0;
}

// A malformed receipt or a failed checkpoint is not a rejected GitHub POST.
// Leave the intent intact so the next attempt can only read it back.
async function checkpointComment(job: Job<IssueJobData>, commentId: number): Promise<boolean> {
    if (!validCommentId(commentId)) return false;
    try {
        await job.updateData({ ...job.data, retryCommentId: commentId });
        return true;
    } catch { return false; }
}

/** Persist the intent before POST. Once its outcome is ambiguous, including
 * failure to save a successful response, stay with this owner and read back.
 * A transient read error is not proof that the original POST failed. */
export async function publishOwnedFollowup(job: Job<IssueJobData>, dispatchId: string, io = githubCommentIO): Promise<boolean> {
    const { durableFollowup: prepared, repoOwner: owner, repoName: repo, number } = job.data;
    if (!prepared || validCommentId(job.data.retryCommentId)) return true;
    const started = prepared.commentStarted || job.data.retryCommentId !== undefined;
    const target = { owner, repo, issue_number: number };
    const marker = `<!-- propr-dispatch-followup:${dispatchId} -->`;
    let existing;
    try {
        existing = await io.read(target, marker);
    } catch (error) {
        if (started) return false;
        throw error;
    }
    if (existing !== undefined) return checkpointComment(job, existing);
    if (started) return false;
    await job.updateData({ ...job.data, durableFollowup: { ...prepared, commentStarted: true } });
    let commentId;
    try {
        commentId = await io.post(target, `${prepared.body}\n\n${marker}`);
    } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (status && [400, 401, 403, 404, 410, 422, 429].includes(status)) {
            await job.updateData({ ...job.data, durableFollowup: { ...prepared, commentStarted: false } });
            throw error;
        }
        return false;
    }
    return checkpointComment(job, commentId);
}
