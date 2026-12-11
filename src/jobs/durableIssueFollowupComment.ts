import type { Job } from 'bullmq';
import type { IssueJobData } from '@propr/core';

const githubCommentIO = {
    async read(target: { owner: string; repo: string; issue_number: number }, body: string): Promise<number | undefined> {
        const { getAuthenticatedOctokit, detectVerifiedBotUsername } = await import('@propr/core');
        const octokit = await getAuthenticatedOctokit();
        const bot = (await detectVerifiedBotUsername()).toLowerCase();
        const comments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, per_page: 100 });
        return comments.find(comment => comment.user?.login?.toLowerCase() === bot && comment.body === body)?.id;
    },
    async post(target: { owner: string; repo: string; issue_number: number }, body: string): Promise<number> {
        const { getAuthenticatedOctokit } = await import('@propr/core');
        const octokit = await getAuthenticatedOctokit();
        return (await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, body })).data.id;
    },
};

/** Persist the intent before POST. Once its outcome is ambiguous, including
 * failure to save a successful response, stay with this owner and read back.
 * A transient read error is not proof that the original POST failed. */
export async function publishOwnedFollowup(job: Job<IssueJobData>, dispatchId: string, io = githubCommentIO): Promise<boolean> {
    const { durableFollowup: prepared, repoOwner: owner, repoName: repo, number } = job.data;
    if (!prepared || job.data.retryCommentId !== undefined) return true;
    const target = { owner, repo, issue_number: number };
    const body = `${prepared.body}\n\n<!-- propr-dispatch-followup:${dispatchId} -->`;
    let existing;
    try {
        existing = await io.read(target, body);
    } catch (error) {
        if (prepared.commentStarted) return false;
        throw error;
    }
    if (existing !== undefined) {
        try {
            await job.updateData({ ...job.data, retryCommentId: existing });
            return true;
        } catch { return false; }
    }
    if (prepared.commentStarted) return false;
    await job.updateData({ ...job.data, durableFollowup: { ...prepared, commentStarted: true } });
    let commentId;
    try {
        commentId = await io.post(target, body);
    } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (status && [400, 401, 403, 404, 410, 422, 429].includes(status)) {
            await job.updateData({ ...job.data, durableFollowup: { ...prepared, commentStarted: false } });
            throw error;
        }
        return false;
    }
    // A checkpoint failure says nothing about the GitHub response. In
    // particular never treat its HTTP status as a rejected GitHub POST.
    try {
        await job.updateData({ ...job.data, retryCommentId: commentId });
        return true;
    } catch {
        return false;
    }
}
