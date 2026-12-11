import type { Job } from 'bullmq';
import { getAuthenticatedOctokit, getBotUsername, type IssueJobData } from '@propr/core';

/** A follow-up is posted once per accepted dispatch. If the POST outcome is
 * unknown, the same parent waits for a verified read-back, never reposts. */
export async function publishOwnedFollowup(job: Job<IssueJobData>, dispatchId: string): Promise<boolean> {
    const { durableFollowup: prepared, repoOwner: owner, repoName: repo, number } = job.data;
    if (!prepared || job.data.retryCommentId !== undefined) return true;
    const octokit = await getAuthenticatedOctokit();
    const target = { owner, repo, issue_number: number };
    const marker = `<!-- propr-dispatch-followup:${dispatchId} -->`;
    const bot = getBotUsername()?.toLowerCase();
    if (!bot) throw new Error('Cannot verify the app identity for an accepted follow-up');
    const comments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, per_page: 100 });
    const existing = comments.find(comment => comment.user?.login?.toLowerCase() === bot && comment.body?.split('\n').at(-1) === marker);
    if (existing) {
        await job.updateData({ ...job.data, retryCommentId: existing.id });
        return true;
    }
    if (prepared.commentStarted) return false;
    await job.updateData({ ...job.data, durableFollowup: { ...prepared, commentStarted: true } });
    try {
        const { data: comment } = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            ...target, body: `${prepared.body}\n\n${marker}`,
        });
        await job.updateData({ ...job.data, retryCommentId: comment.id });
        return true;
    } catch (error) {
        const { status } = error as { status?: number };
        if (status && [400, 401, 403, 404, 410, 422, 429].includes(status)) {
            await job.updateData({ ...job.data, durableFollowup: { ...prepared, commentStarted: false } });
            throw error;
        }
        return false;
    }
}
