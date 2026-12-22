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

class PreviewPolicyRefusal extends Error {}

export function selectedPreviewTypes(settings: VisualPreviewSettings, requested?: MediaType): MediaType[] {
    if (!settings.enabled) throw new PreviewPolicyRefusal('Visual previews are disabled for this repository or restricted by its workflow.');
    const allowed = settings.requestableTypes ?? ['image', 'video'];
    const types = [...new Set(requested ? [requested] : settings.types)];
    if (!types.length || types.some(type => !allowed.includes(type))) throw new PreviewPolicyRefusal('The requested preview format is not allowed by the repository workflow.');
    return types;
}

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
interface Checked { sha: string; settings: VisualPreviewSettings; request: CaptureRequest }
type PRBlock = 'closed' | 'head_changed';
type BlockedIntent = { sha: string; prBlock: PRBlock };
type Intent = Checked | { sha: string; unavailable: string } | BlockedIntent;
const PR_BLOCK_NOTICE: Record<PRBlock, string> = {
    closed: 'The pull request closed before the preview was published. No media was published. Reopen it and request a new preview if needed.',
    head_changed: 'The pull request head changed before the preview was published. No media was published. Post a new `/preview` request for the current head.',
};

function isBlockedIntent(intent: Intent): intent is BlockedIntent {
    return 'prBlock' in intent;
}

export function checkPreviewPolicy(sha: string, settings: VisualPreviewSettings, meta: {mediaType?: MediaType; instructions: string}): Intent {
    try {
        return { sha, settings, request: { sha, types: selectedPreviewTypes(settings, meta.mediaType),
            instructions: settings.instructions ?? '', context: meta.instructions } };
    } catch (error) {
        if (error instanceof PreviewPolicyRefusal) return { sha, unavailable: error.message };
        throw error;
    }
}

function sourceOf(data: CommentJobData) {
    const source = data.comments?.[0];
    if (!source || !data.commandCommentUpdatedAt || !data.commandCommentId || source.id !== data.commandCommentId || source.type !== data.commandCommentType ||
        !data.commandCommentCreatedAt || data.commandMeta?.mode !== 'preview' || data.commandMeta.error) return;
    return { source, expected: data.commandMeta };
}

const intentReaders = { loadMonitoredReposStrict, githubWritePermission };

export async function checkPreviewIntent(api: Octokit, data: CommentJobData, readers = intentReaders): Promise<Intent | undefined> {
    const { repoOwner: owner, repoName: repo, pullRequestNumber: pull_number, commandCommentId } = data;
    const origin = sourceOf(data);
    const sha = data.previewHeadSha;
    if (!origin || !sha || !/^[0-9a-f]{40}$/.test(sha) || !commandCommentId) return;
    const enabled = await readers.loadMonitoredReposStrict();
    const repository = owner + '/' + repo;
    const pull = (await api.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number })).data;
    if (pull.head.repo?.id !== pull.base.repo.id || pull.base.repo.full_name.toLowerCase() !== repository.toLowerCase() ||
        !enabled.some(r => r.enabled && r.name.toLowerCase() === repository.toLowerCase() && (!r.baseBranch || r.baseBranch === pull.base.ref))) return;
    const meta = await currentCommand(api, { owner, repo, repository, canWrite: readers.githubWritePermission }, origin,
        { created: data.commandCommentCreatedAt, updated: data.commandCommentUpdatedAt, pullUrl: pull.url, issueUrl: pull.issue_url });
    // Only the original, still authorized request may receive a PR-state notice.
    if (!meta) return;
    if (pull.state === 'closed') return { sha, prBlock: 'closed' };
    if (pull.state !== 'open') return;
    if (pull.head.sha !== sha) return { sha, prBlock: 'head_changed' };
    const settings = refineWorkflowPreviews(await loadRepositoryVisualPreviewSettings(repository),
        await prepareRepositoryWorkflow({ octokit: api, repoOwner: owner, repoName: repo, baseBranch: pull.base.sha }));
    return checkPreviewPolicy(sha, settings, meta);
}

async function currentCommand(api: Octokit, {owner, repo, repository, canWrite}: {owner: string; repo: string; repository: string; canWrite: typeof githubWritePermission},
    { source, expected }: NonNullable<ReturnType<typeof sourceOf>>, { created, updated, pullUrl, issueUrl }: { created?: string; updated?: string; pullUrl: string; issueUrl: string }) {
    const params = { owner, repo, comment_id: source.id };
    const comment = await readPreviewComment(async () => source.type === 'review'
        ? (await api.request('GET /repos/{owner}/{repo}/pulls/comments/{comment_id}', params)).data
        : (await api.request('GET /repos/{owner}/{repo}/issues/comments/{comment_id}', params)).data);
    if (!comment) return;
    const target = 'pull_request_url' in comment ? comment.pull_request_url : comment.issue_url;
    if (target !== ('pull_request_url' in comment ? pullUrl : issueUrl) ||
        !matchesPreviewRevision(comment, created, updated) || comment.user?.type !== 'User' ||
        comment.user.login.toLowerCase() !== source.author.toLowerCase() || comment.body !== (source.agentAdmissionParentProof ?? source.body) ||
        !await canWrite(repository, comment.user.login)) return;
    const parsed = parseSlashCommand(comment.body);
    const meta = parsed && buildCommandMeta(parsed);
    if (!meta || meta.mode !== 'preview' || meta.error || meta.mediaType !== expected.mediaType || meta.instructions !== expected.instructions) return;
    return meta;
}

export function matchesPreviewRevision(comment: {created_at: string; updated_at?: string | null}, created?: string, updated?: string): boolean {
    return Boolean(updated && comment.created_at === created && comment.updated_at === updated);
}

/** Deletion/hidden source is withdrawal, not a transient service failure. */
export async function readPreviewComment<T>(read: () => Promise<T>): Promise<T | undefined> {
    try { return await read(); }
    catch (error) {
        if ((error as {status?: number})?.status === 404) return undefined;
        throw error;
    }
}

/** Fetch an immutable archive with the worker's GitHub client. Never render in
 * the working clone or pass git, GitHub credentials or a host mount to the PR. */
export async function headArchive(api: Pick<Octokit, 'request'>, owner: string, repo: string, ref: string): Promise<Buffer> {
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

class PreviewPublicationWithdrawn extends Error {}
class PreviewPullChanged extends Error {
    constructor(readonly block: PRBlock) { super(); }
}

const previewCancelled = (): JobResult => ({ status: 'cancelled', reason: 'preview_request_changed' });

async function notifyPRBlock(deps: StandalonePreviewDeps, block: PRBlock, id?: number): Promise<JobResult> {
    // Revalidate the source and permission immediately before writing status.
    // A real withdrawal supersedes the earlier PR-state change.
    const latest = await deps.check();
    if (latest) {
        const reason = PR_BLOCK_NOTICE[isBlockedIntent(latest) ? latest.prBlock : block];
        if (id === undefined) await deps.open(reason);
        else await deps.failure(id, reason);
    }
    return previewCancelled();
}

function samePreviewRequest(previous: Checked, next?: Intent): next is Checked {
    return Boolean(next && 'request' in next && next.sha === previous.sha
        && JSON.stringify(next.request) === JSON.stringify(previous.request)
        && next.settings.connectInlinePreview === previous.settings.connectInlinePreview);
}

export interface StandalonePreviewDeps {
    check(): Promise<Intent | undefined>;
    open(initialStatus?: string): Promise<number>;
    archive(sha: string): Promise<Buffer>;
    capture(image: string, archive: Buffer, request: CaptureRequest): Promise<Map<MediaType, Buffer>>;
    image(): string;
    publish(id: number, directory: string, changedFiles: string[], checked: Checked & {beforeCommentUpdate: () => Promise<void>}): Promise<boolean>;
    failure(id: number, message: string): Promise<void>;
}

/** All media is temporary and lives only long enough for the established
 * publisher to validate it and upload it under this repository's policy. */
export async function executeStandalonePreview(deps: StandalonePreviewDeps): Promise<JobResult> {
    const checked = await deps.check();
    if (!checked) return previewCancelled();
    if (isBlockedIntent(checked)) return notifyPRBlock(deps, checked.prBlock);
    const id = await deps.open();
    if ('unavailable' in checked) {
        await deps.failure(id, checked.unavailable);
        return { status: 'failed', reason: checked.unavailable };
    }
    let dir: string | undefined;
    try {
        const image = deps.image();
        const outputs = await deps.capture(image, await deps.archive(checked.sha), checked.request);
        const current = await deps.check();
        if (!current) return previewCancelled();
        if (isBlockedIntent(current)) return notifyPRBlock(deps, current.prBlock, id);
        if (!samePreviewRequest(checked, current)) {
            await deps.failure(id, 'The preview settings changed. No media was published.');
            return previewCancelled();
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
        const delivered = await deps.publish(id, dir, files, { ...current, beforeCommentUpdate: async () => {
            // Uploaded GitHub attachments are not transactionally deletable, and
            // managed uploads may return an already referenced, idempotent asset.
            // Never remove those blindly. On withdrawal publish no links; local
            // staging is always removed below and Connect retains its normal TTL.
            const final = await deps.check().catch(() => undefined);
            if (final && isBlockedIntent(final)) throw new PreviewPullChanged(final.prBlock);
            if (!samePreviewRequest(current, final)) throw new PreviewPublicationWithdrawn();
        } });
        return { status: delivered ? 'completed' : 'failed', reason: delivered ? undefined : 'preview_publication_incomplete', previewHeadSha: current.sha };
    } catch (error) {
        // A failure is not authority to write after a user withdrew the request.
        if (error instanceof PreviewPublicationWithdrawn) return previewCancelled();
        if (error instanceof PreviewPullChanged) return notifyPRBlock(deps, error.block, id);
        const current = await deps.check();
        if (!current) return previewCancelled();
        if (isBlockedIntent(current)) return notifyPRBlock(deps, current.prBlock, id);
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
    'The PR archive was invalid or exceeded the 256 MiB expanded capture limit.',
    'The configured local preview image is unavailable.', 'Use a preview image without Docker VOLUME declarations.',
]);

export async function checkUnwithdrawnPreview(readAbort: () => Promise<string | null>, check: () => Promise<Intent | undefined>): Promise<Intent | undefined> {
    if (await readAbort()) return;
    // An edit/delete may set the abort while live authorization checks are in flight.
    const checked = await check();
    return checked && !await readAbort() ? checked : undefined;
}

export async function processPullRequestPreviewJob(job: Job<CommentJobData>, readAbort: (taskId: string) => Promise<string | null>): Promise<JobResult> {
    const api = await getAuthenticatedOctokit();
    const data = job.data;
    const { repoOwner: owner, repoName: repo, pullRequestNumber: issue_number } = data;
    const taskId = String(job.id);
    const heading = '**Visual preview** · PR #' + issue_number + ' at `' + data.previewHeadSha + '`';
    const writeStatus = async (comment_id: number, reason: string) => {
        await api.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', { owner, repo, comment_id, body: heading + '\n\n' + reason });
    };
    return executeStandalonePreview({
        check: () => checkUnwithdrawnPreview(() => readAbort(taskId), () => checkPreviewIntent(api, data)),
        open: async initialStatus => {
            const receipt = job.progress as { previewStartingComment?: number } | undefined;
            if (receipt?.previewStartingComment) {
                if (initialStatus) await writeStatus(receipt.previewStartingComment, initialStatus);
                return receipt.previewStartingComment;
            }
            const status = initialStatus ?? 'Requested. Media is published here only while the request, permissions and PR head remain current.';
            const created = await api.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
                { owner, repo, issue_number, body: heading + '\n\n' + status });
            await job.updateProgress({ previewStartingComment: created.data.id });
            return created.data.id;
        },
        archive: sha => headArchive(api, owner, repo, sha),
        image: configuredPreviewImage,
        capture: captureInLocalDocker,
        failure: writeStatus,
        publish: async (startingCommentId, worktreePath, changedFiles, current) => {
            const evidence = await collectVisualPreviewEvidence({ worktreePath, changedFiles, settings: { ...current.settings,
                types: current.request.types, requestableTypes: current.request.types } });
            if (evidence.assets.length !== current.request.types.length) throw new Error('Evidence did not pass the repository publication policy.');
            const result = await publishPullRequestCommentVisualPreviews({ taskId, owner, repo, pullRequestNumber: issue_number,
                octokit: api as unknown as Parameters<typeof publishPullRequestCommentVisualPreviews>[0]['octokit'],
                evidence: { ...evidence, taskId }, worktreePath, body: heading, startingCommentId, reportDelivery: true, beforeCommentUpdate: current.beforeCommentUpdate });
            return result.allAssetsDelivered === true;
        },
    });
}
