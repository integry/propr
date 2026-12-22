import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { loadMonitoredReposRaw, resolveRepositoryVisualPreviewSettings } from '../config/configManager.js';
import { githubWritePermission } from '../plugins/pluginCommands.js';
import type { PreviewCommandMeta } from './slashCommandParser.js';

interface PreviewTarget { owner: string; repo: string; prNumber: number }

/** The durable job must be bound to the current head; never trust a possibly stale webhook snapshot. */
export async function authorizePreviewCommand(
    { owner, repo, prNumber }: PreviewTarget,
    author: { login: string; type?: string } | undefined,
    command: PreviewCommandMeta,
) {
    const repository = `${owner}/${repo}`;
    if (author?.type !== 'User' || !author.login || !await githubWritePermission(repository, author.login)) {
        return { message: 'A human commenter with repository write access must request the preview.' } as const;
    }
    const octokit = await getAuthenticatedOctokit();
    const refuse = async (message: string) => {
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner, repo, issue_number: prNumber, body: `ProPR did not start a preview: ${message}`,
        });
        return { message } as const;
    };
    if (command.error) return refuse(command.error);
    const policy = resolveRepositoryVisualPreviewSettings(await loadMonitoredReposRaw(), repository);
    if (!policy.enabled) return refuse('Visual previews are disabled for this repository.');
    const { data: pr } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: prNumber });
    if (pr.state !== 'open' || pr.head.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
        !pr.head.ref || !/^[0-9a-f]{40}$/i.test(pr.head.sha ?? '')) {
        return refuse('An open pull request with a verifiable head in this repository is required.');
    }
    return { branchName: pr.head.ref, headSha: pr.head.sha, labels: pr.labels ?? [] } as const;
}
