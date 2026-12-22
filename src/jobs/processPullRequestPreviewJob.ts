import type { Job } from 'bullmq';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    buildCommandMeta, collectVisualPreviewEvidence, getAuthenticatedOctokit, githubWritePermission,
    loadMonitoredReposStrict, loadRepositoryVisualPreviewSettings, parseSlashCommand, refineWorkflowPreviews, VISUAL_PREVIEW_DIRECTORY,
    type CommentJobData, type JobResult, type VisualPreviewSettings,
} from '@propr/core';
import { publishPullRequestCommentVisualPreviews } from '../github/visualPreviewAttachments.js';
import { prepareRepositoryWorkflow } from './repositoryWorkflow.js';
import { captureInLocalDocker, configuredPreviewImage, fileName, type CaptureRequest, type MediaType } from './previewSandbox.js';

export function selectedPreviewTypes(settings: VisualPreviewSettings, requested?: MediaType): MediaType[] {
    if (!settings.enabled) throw new Error('Visual previews are disabled for this repository or restricted by its workflow.');
    const allowed = settings.requestableTypes ?? ['image', 'video'];
    const types = [...new Set(requested ? [requested] : settings.types)];
    if (!types.length || types.some(type => !allowed.includes(type))) throw new Error('The requested preview format is not allowed by the repository workflow.');
    return types;
}

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
interface Checked { sha: string; settings: VisualPreviewSettings; request: CaptureRequest }

async function checkIntent(api: Octokit, data: CommentJobData): Promise<Checked | undefined> {
    const { repoOwner: owner, repoName: repo, pullRequestNumber: pull_number, commandCommentId, commandCommentType } = data;
    const source = data.comments?.[0];
    const sha = data.previewHeadSha;
    if (!sha || !/^[0-9a-f]{40}$/.test(sha) || !source || source.id !== commandCommentId || !commandCommentId ||
        source.type !== commandCommentType || !data.commandCommentCreatedAt || data.commandMeta?.mode !== 'preview') return;
    const enabled = await loadMonitoredReposStrict();
    const repository = owner + '/' + repo;
    const pull = (await api.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number })).data;
    if (pull.state !== 'open' || pull.head.sha !== sha || pull.head.repo?.id !== pull.base.repo.id ||
        pull.base.repo.full_name.toLowerCase() !== repository.toLowerCase() ||
        !enabled.some(r => r.enabled && r.name.toLowerCase() === repository.toLowerCase() && (!r.baseBranch || r.baseBranch === pull.base.ref))) return;
    const params = { owner, repo, comment_id: commandCommentId };
    const comment = commandCommentType === 'review'
        ? (await api.request('GET /repos/{owner}/{repo}/pulls/comments/{comment_id}', params)).data
        : (await api.request('GET /repos/{owner}/{repo}/issues/comments/{comment_id}', params)).data;
    const target = 'pull_request_url' in comment ? comment.pull_request_url : comment.issue_url;
    if (target !== ('pull_request_url' in comment ? pull.url : pull.issue_url) ||
        comment.created_at !== data.commandCommentCreatedAt || comment.user?.type !== 'User' ||
        comment.user.login.toLowerCase() !== source.author.toLowerCase() || comment.body !== (source.agentAdmissionParentProof ?? source.body) ||
        !await githubWritePermission(repository, comment.user.login)) return;
    const parsed = parseSlashCommand(comment.body);
    const meta = parsed && buildCommandMeta(parsed);
    if (!meta || meta.mode !== 'preview' || meta.error || data.commandMeta.error || meta.mediaType !== data.commandMeta.mediaType || meta.instructions !== data.commandMeta.instructions) return;
    const settings = refineWorkflowPreviews(await loadRepositoryVisualPreviewSettings(repository),
        await prepareRepositoryWorkflow({ octokit: api, repoOwner: owner, repoName: repo, baseBranch: pull.base.sha }));
    return { sha, settings, request: { sha, types: selectedPreviewTypes(settings, meta.mediaType), instructions: settings.instructions ?? '', context: meta.instructions } };
}

/** Fetch an immutable archive with the worker's GitHub client. Never render in
 * the working clone or pass git, GitHub credentials or a host mount to the PR. */
async function headArchive(api: Octokit, owner: string, repo: string, ref: string): Promise<Buffer> {
    const abort = new AbortController();
    try {
        const { data } = await api.request('GET /repos/{owner}/{repo}/tarball/{ref}', {
            owner, repo, ref, request: { parseSuccessResponseBody: false, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)]) },
        });
        let length = 0;
        const chunks: Uint8Array[] = [];
        for await (const chunk of data as unknown as AsyncIterable<Uint8Array>) {
            length += chunk.byteLength;
            if (length > 64 * 1024 * 1024) throw new Error('The PR archive exceeds the 64 MiB offline capture limit.');
            chunks.push(chunk);
        }
        if (!length) throw new Error('No PR source archive was available.');
        return Buffer.concat(chunks);
    } finally { abort.abort(); }
}

export interface StandalonePreviewDeps {
    check(): Promise<Checked | undefined>;
    open(): Promise<number>;
    archive(sha: string): Promise<Buffer>;
    capture(image: string, archive: Buffer, request: CaptureRequest): Promise<Map<MediaType, Buffer>>;
    image(): string;
    publish(id: number, directory: string, changedFiles: string[], checked: Checked): Promise<boolean>;
    failure(id: number, message: string): Promise<void>;
}

/** All media is temporary and lives only long enough for the established
 * publisher to validate it and upload it under this repository's policy. */
export async function executeStandalonePreview(deps: StandalonePreviewDeps): Promise<JobResult> {
    const checked = await deps.check();
    if (!checked) return { status: 'cancelled', reason: 'preview_request_changed' };
    const id = await deps.open();
    let dir: string | undefined;
    try {
        const image = deps.image();
        const outputs = await deps.capture(image, await deps.archive(checked.sha), checked.request);
        const current = await deps.check();
        if (!current || current.sha !== checked.sha || JSON.stringify(current.request) !== JSON.stringify(checked.request)) {
            await deps.failure(id, 'The PR head, request, permissions or preview settings changed. No media was published.');
            return { status: 'cancelled', reason: 'preview_request_changed' };
        }
        dir = await mkdtemp(join(tmpdir(), 'propr-preview-capture-'));
        await mkdir(join(dir, VISUAL_PREVIEW_DIRECTORY), { recursive: true, mode: 0o700 });
        const files = [];
        for (const type of current.request.types) {
            const bytes = outputs.get(type);
            if (!bytes?.length) throw new Error('Capture did not produce the requested ' + type + '.');
            const rel = VISUAL_PREVIEW_DIRECTORY + '/' + fileName(type);
            await writeFile(join(dir, rel), bytes, { mode: 0o600, flag: 'wx' });
            files.push(rel);
        }
        const delivered = await deps.publish(id, dir, files, current);
        return { status: delivered ? 'completed' : 'failed', reason: delivered ? undefined : 'preview_publication_incomplete', previewHeadSha: current.sha };
    } catch (error) {
        // Never echo arbitrary GitHub, provider, Docker or command output to a PR.
        const message = error instanceof Error ? error.message : '';
        const safe = SAFE_REASONS.has(message) ? message : 'Could not complete the capture or publish the requested media.';
        await deps.failure(id, safe);
        return { status: 'failed', reason: safe };
    } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
    }
}
const SAFE_REASONS = new Set([
    'Standalone preview capture requires a local Docker worker.',
    'Set PROPR_PREVIEW_CAPTURE_IMAGE to the ID (sha256:…) of a locally provisioned offline capture image.',
    'The selected PR head has no .propr/preview.sh capture recipe.',
    'Video capture requires ffmpeg with libx264 in the offline capture image.',
    'The capture recipe did not produce the requested image (preview.png).',
    'The capture recipe did not produce the requested video (preview.mp4).',
    'The captured media is not a regular file within the capture size limit.',
    'The offline repository capture recipe failed.', 'Preview capture timed out.',
    'Local preview capture failed; check the provisioned image and Docker availability.',
    'The PR archive exceeds the 64 MiB offline capture limit.',
]);

export async function processPullRequestPreviewJob(job: Job<CommentJobData>): Promise<JobResult> {
    const api = await getAuthenticatedOctokit();
    const data = job.data;
    const { repoOwner: owner, repoName: repo, pullRequestNumber: issue_number } = data;
    const taskId = String(job.id);
    const heading = '**Visual preview** · PR #' + issue_number + ' at `' + data.previewHeadSha + '`';
    return executeStandalonePreview({
        check: () => checkIntent(api, data),
        open: async () => {
            const receipt = job.progress as { previewStartingComment?: number } | undefined;
            if (receipt?.previewStartingComment) return receipt.previewStartingComment;
            const created = await api.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
                { owner, repo, issue_number, body: heading + '\n\nCapturing the requested media.' });
            await job.updateProgress({ previewStartingComment: created.data.id });
            return created.data.id;
        },
        archive: sha => headArchive(api, owner, repo, sha),
        image: configuredPreviewImage,
        capture: captureInLocalDocker,
        failure: async (comment_id, reason) => { await api.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}',
            { owner, repo, comment_id, body: heading + '\n\n' + reason }); },
        publish: async (startingCommentId, worktreePath, changedFiles, current) => {
            const evidence = await collectVisualPreviewEvidence({ worktreePath, changedFiles, settings: { ...current.settings,
                types: current.request.types, requestableTypes: current.request.types } });
            if (evidence.assets.length !== current.request.types.length) throw new Error('Evidence did not pass the repository publication policy.');
            const result = await publishPullRequestCommentVisualPreviews({ taskId, owner, repo, pullRequestNumber: issue_number,
                octokit: api as unknown as Parameters<typeof publishPullRequestCommentVisualPreviews>[0]['octokit'],
                evidence: { ...evidence, taskId }, worktreePath, body: heading, startingCommentId, reportDelivery: true });
            return result.allAssetsDelivered === true;
        },
    });
}
