import {
  githubInlineEligibility,
  supportsPreviewInlineDerivative,
  VISUAL_PREVIEW_CONTENT_TYPES,
  type ConnectInlinePreviewPolicy,
  type GitHubAttachmentCapacity,
} from '@propr/shared';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { publicPreviewText, publicEvidenceForPublication, publishedOriginal } from './visualPreviewPublication.js';
import { writePullRequestBody } from './pullRequestBodyWriter.js';
import { storeManagedVisualPreviewOriginals, type ManagedVisualPreviewAssetResult } from './managedVisualPreviewStorage.js';
import {
  appendVisualPreviewSection,
  createPublishedVisualPreviewMetadata,
  isSupportedVisualPreviewUploadToken,
  isVisualPreviewCredentialError,
  loadMonitoredReposStrict,
  resolveRepositoryVisualPreviewSettings,
  markVisualPreviewOAuthCredentialReauthRequired,
  renderVisualPreviewSection,
  redactVisualPreviewPaths,
  resolveVisualPreviewUploadToken as resolveStoredVisualPreviewUploadToken,
  trustedGitHubAttachmentUrl,
  VisualPreviewCredentialError,
  VISUAL_PREVIEW_UPLOAD_TOKEN_ENV,
  type PublishedVisualPreviewAssetInput,
  type VisualPreviewEvidence
} from '@propr/core';

interface VisualPreviewAssetUploadOptions {
  capacity?: GitHubAttachmentCapacity;
  absolutePath: string;
  authToken: string;
  repositoryId: number;
}

export type VisualPreviewAssetUploader = (options: VisualPreviewAssetUploadOptions) => Promise<string>;

export { VISUAL_PREVIEW_UPLOAD_TOKEN_ENV };

export class VisualPreviewUploadAuthenticationError extends Error {
  readonly code = 'VISUAL_PREVIEW_AUTH_REJECTED';

  constructor(message: string) {
    super(message);
    this.name = 'VisualPreviewUploadAuthenticationError';
  }
}

export function isVisualPreviewUploadAuthenticationError(error: unknown): boolean {
  return isVisualPreviewCredentialError(error) || error instanceof VisualPreviewUploadAuthenticationError || (
    error instanceof Error
    && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    && (error as { code: string }).code.startsWith('VISUAL_PREVIEW_AUTH_')
  );
}

/**
 * GitHub's user-attachment endpoint does not accept GitHub App installation
 * tokens. Keep this credential separate from the installation token used for
 * normal API requests and git operations.
 */
export async function resolveVisualPreviewUploadToken(
  environment?: NodeJS.ProcessEnv
): Promise<string> {
  if (!environment) return resolveStoredVisualPreviewUploadToken();
  const token = environment[VISUAL_PREVIEW_UPLOAD_TOKEN_ENV]?.trim();
  if (token && isSupportedVisualPreviewUploadToken(token)) return token;
  if (token) {
    throw new VisualPreviewCredentialError(
      'VISUAL_PREVIEW_AUTH_UNSUPPORTED',
      `${VISUAL_PREVIEW_UPLOAD_TOKEN_ENV} is not a GitHub OAuth or personal access token supported by attachment uploads.`,
    );
  }

  throw new VisualPreviewCredentialError(
    'VISUAL_PREVIEW_AUTH_MISSING',
    `${VISUAL_PREVIEW_UPLOAD_TOKEN_ENV} is not configured; GitHub attachment uploads require `
    + 'an OAuth token, classic personal access token, or fine-grained personal access token '
    + 'for a user with write access to the repository. GitHub App installation tokens cannot upload attachments.'
  );
}

async function validateAttachmentFile(absolutePath: string, capacity?: GitHubAttachmentCapacity): Promise<number> {
  const contentType = VISUAL_PREVIEW_CONTENT_TYPES[path.extname(absolutePath).toLowerCase()];
  if (!contentType) throw new Error(`Unsupported visual preview attachment type: ${path.basename(absolutePath)}`);
  let size: number;
  try { size = (await stat(absolutePath)).size; }
  catch { throw new Error('Visual preview source is unavailable'); }
  const eligibility = githubInlineEligibility(contentType, size, capacity);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'size-limit-exceeded') throw new Error(`Visual preview exceeds the GitHub attachment limit of ${eligibility.limitBytes / (1024 * 1024)} MiB`);
    throw new Error(`Invalid visual preview attachment: ${eligibility.reason}`);
  }
  return eligibility.limitBytes;
}

async function markRejectedUploadCredential(): Promise<void> {
  try {
    await markVisualPreviewOAuthCredentialReauthRequired('github_rejected_token');
  } catch {
    // Preserve the original upload error. The Settings status can recover
    // once database access is restored.
  }
}

export interface GitHubAttachmentUploadOptions {
  name: string;
  contentType: string;
  body: Buffer;
  authToken: string;
  repositoryId: number;
}

/** Uploads bytes to GitHub's user-attachment storage and returns the trusted asset URL. */
export async function uploadGitHubAttachment({
  name,
  contentType,
  body,
  authToken,
  repositoryId,
}: GitHubAttachmentUploadOptions): Promise<string> {
  const uploadUrl = new URL('https://uploads.github.com/user-attachments/assets');
  uploadUrl.searchParams.set('name', name);
  uploadUrl.searchParams.set('content_type', contentType);
  uploadUrl.searchParams.set('repository_id', String(repositoryId));

  let response: Response;
  try {
    response = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${authToken}`,
        'Content-Length': String(body.byteLength),
        'Content-Type': 'application/octet-stream',
        'User-Agent': 'ProPR',
      },
      body,
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new Error('GitHub visual preview upload is unavailable');
  }

  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // Discard best-effort: cancellation failure must not expose or replace the upload error.
    }
    const message = response.status === 404
      ? `GitHub could not upload ${name} because the token owner does not have write access to the repository`
      : `GitHub could not upload ${name} (HTTP ${response.status})`;
    if (response.status === 401) await markRejectedUploadCredential();
    if ([401, 403, 404].includes(response.status)) throw new VisualPreviewUploadAuthenticationError(message);
    throw new Error(message);
  }

  const payload = await response.json() as { url?: unknown };
  const attachmentUrl = trustedGitHubAttachmentUrl(payload.url);
  if (!attachmentUrl) {
    throw new Error('GitHub uploaded a visual preview but did not return a valid attachment URL');
  }
  return attachmentUrl;
}

export const uploadVisualPreviewAsset: VisualPreviewAssetUploader = async ({
  absolutePath,
  authToken,
  repositoryId,
  capacity,
}) => {
  const contentType = VISUAL_PREVIEW_CONTENT_TYPES[path.extname(absolutePath).toLowerCase()];
  if (!contentType) throw new Error(`Unsupported visual preview attachment type: ${path.basename(absolutePath)}`);

  const limit = await validateAttachmentFile(absolutePath, capacity);
  let body: Buffer;
  try { body = await readFile(absolutePath); }
  catch { throw new Error('Visual preview source is unavailable'); }
  if (body.byteLength > limit) throw new Error('Visual preview grew beyond the GitHub attachment limit');
  return uploadGitHubAttachment({ name: path.basename(absolutePath), contentType, body, authToken, repositoryId });
};

interface BaseVisualPreviewPublicationOptions {
  taskId?: string;
  pullRequestNumber: number;
  owner: string;
  repo: string;
  body: string;
  evidence: VisualPreviewEvidence;
  /** Optional injection used by callers with an already-resolved upload credential. */
  authToken?: string;
  worktreePath: string;
  uploadAsset?: VisualPreviewAssetUploader;
  storeOriginals?: typeof storeManagedVisualPreviewOriginals;
  loadConnectInlinePolicy?: (repository: string) => Promise<ConnectInlinePreviewPolicy | undefined>;
  trustedConnectOrigin?: string;
}

async function storeOriginalsSafely(
  options: BaseVisualPreviewPublicationOptions,
  inlineAssetIndexes: ReadonlySet<number>,
): Promise<ManagedVisualPreviewAssetResult[]> {
  try {
    return await (options.storeOriginals ?? storeManagedVisualPreviewOriginals)(options.evidence, {
      taskId: options.taskId ?? options.evidence.taskId ?? '',
      repository: `${options.owner}/${options.repo}`,
      pullRequestNumber: options.pullRequestNumber,
      ...(inlineAssetIndexes.size ? { inlineAssetIndexes } : {}),
    });
  } catch {
    // Optional original storage must never interrupt GitHub attachment publication.
    return [];
  }
}

function assertUploadedBodyHasNoLocalPaths(body: unknown, evidence: VisualPreviewEvidence): asserts body is string {
  if (typeof body !== 'string') {
    throw new Error('GitHub uploaded visual previews but did not return the published body');
  }
  const leakedPath = evidence.assets.find(asset => body.includes(asset.absolutePath)
    || body.includes(asset.absolutePath.replaceAll(' ', '%20')));
  if (leakedPath || redactVisualPreviewPaths(body) !== body) {
    throw new Error('GitHub did not replace a local visual preview path with an uploaded attachment URL');
  }
}

function assertUploadedBodyContainsUrls(body: string, uploadedUrls: readonly string[]): void {
  const missingUrl = uploadedUrls.find(url => !body.includes(url));
  if (missingUrl) throw new Error('GitHub published a visual preview comment without every uploaded attachment URL');
}

interface GitHubPreviewRepository {
  id?: unknown;
  visibility?: unknown;
}

function repositoryMetadata(options: PublishPullRequestVisualPreviewOptions) {
  let request: Promise<GitHubPreviewRepository> | undefined;
  return () => request ??= options.octokit.request<{ data: GitHubPreviewRepository }>('GET /repos/{owner}/{repo}', {
    owner: options.owner,
    repo: options.repo,
  }).then(response => response.data);
}


interface InlineCandidate {
  assetIndex: number;
  limitBytes: number;
}

/** Revalidate all staged files before any GitHub request, then select only compliant inline media. */
async function resolveInlineCandidates(evidence: VisualPreviewEvidence): Promise<InlineCandidate[]> {
  const candidates: InlineCandidate[] = [];
  for (const [assetIndex, asset] of evidence.assets.entries()) {
    const contentType = VISUAL_PREVIEW_CONTENT_TYPES[path.extname(asset.absolutePath).toLowerCase()];
    if (!contentType) throw new Error(`Unsupported visual preview attachment type: ${path.basename(asset.absolutePath)}`);
    const eligibility = githubInlineEligibility(contentType, (await stat(asset.absolutePath)).size, evidence.githubAttachmentCapacity);
    if (eligibility.eligible) candidates.push({ assetIndex, limitBytes: eligibility.limitBytes });
    else if (eligibility.reason !== 'size-limit-exceeded') throw new Error(`Invalid visual preview attachment: ${eligibility.reason}`);
  }
  return candidates;
}

function trustedConnectOrigin(options: BaseVisualPreviewPublicationOptions): string {
  return options.trustedConnectOrigin ?? (process.env.PROPR_CONNECT_URL ?? 'https://connect.propr.dev').trim();
}

async function publishMedia(options: PublishPullRequestVisualPreviewOptions) {
  const repository = `${options.owner}/${options.repo}`;
  const context = {
    taskId: options.taskId ?? options.evidence.taskId ?? '',
    repository,
    pullRequestNumber: options.pullRequestNumber,
    trustedConnectOrigin: trustedConnectOrigin(options),
  };
  const inlineCandidates = await resolveInlineCandidates(options.evidence);
  const getRepository = repositoryMetadata(options);
  const { uploadedUrls, uploadFailures } = await uploadInlineCandidates(options, inlineCandidates, getRepository);
  const connectCandidates = options.evidence.assets.flatMap((asset, index) =>
    asset.type === 'image' && !uploadedUrls.has(index) ? [index] : []);
  const inlineAllowed = connectCandidates.length
    ? await canPublishConnectInline(options, repository, getRepository).catch(() => undefined)
    : false;
  const inlineAssetIndexes = new Set(inlineAllowed ? connectCandidates : []);
  const originals = await storeOriginalsSafely(options, inlineAssetIndexes);
  const originalsByIndex = new Map(originals.map(result => [result.assetIndex, result]));
  const candidates = new Set(inlineCandidates.map(candidate => candidate.assetIndex));
  const metadataInputs: PublishedVisualPreviewAssetInput[] = [];
  for (const [assetIndex, asset] of options.evidence.assets.entries()) {
    const managedOriginal = publishedOriginal(originalsByIndex.get(assetIndex), asset, context);
    const githubAttachmentUrl = uploadedUrls.get(assetIndex);
    const failure = uploadFailures.get(assetIndex);
    const connectInline = inlineAssetIndexes.has(assetIndex);
    let unavailableReason: PublishedVisualPreviewAssetInput['unavailableReason'];
    if (!githubAttachmentUrl && managedOriginal && asset.type === 'image' && supportsPreviewInlineDerivative(managedOriginal.contentType)) {
      unavailableReason = inlineAllowed === false ? 'connect-original-only' : 'connect-inline-failed';
    }
    if (!githubAttachmentUrl && !unavailableReason) {
      unavailableReason = !candidates.has(assetIndex) ? 'github-inline-limit'
        : isVisualPreviewUploadAuthenticationError(failure) ? 'github-authentication-failed' : 'github-inline-failed';
    }
    metadataInputs.push({ assetIndex, relativePath: asset.relativePath, githubAttachmentUrl, managedOriginal, connectInline, unavailableReason });
  }

  const metadata = createPublishedVisualPreviewMetadata(options.evidence, { ...context, assets: metadataInputs });
  const publicEvidence = publicEvidenceForPublication(options.evidence, metadata, originalsByIndex);
  return {
    body: appendVisualPreviewSection(publicPreviewText(options.body, options.evidence), renderVisualPreviewSection(publicEvidence, { published: metadata })),
    allAssetsDelivered: metadata.assets.length === options.evidence.assets.length
      && metadata.assets.every(asset => Boolean(asset.githubAttachmentUrl || asset.managedViewerUrl)),
    originalOnlyLinks: metadata.assets.flatMap(asset => !asset.githubAttachmentUrl && !asset.connectInlineUrl && asset.managedViewerUrl
      ? [`[Full-size original](${asset.managedViewerUrl})`] : []),
    inlineUrls: metadata.assets.flatMap(asset => asset.githubAttachmentUrl ?? asset.connectInlineUrl ?? []),
  };
}

async function canPublishConnectInline(
  options: BaseVisualPreviewPublicationOptions,
  repository: string,
  getRepository: () => Promise<GitHubPreviewRepository>,
): Promise<boolean> {
  const policy = options.loadConnectInlinePolicy
    ? await options.loadConnectInlinePolicy(repository)
    : resolveRepositoryVisualPreviewSettings(await loadMonitoredReposStrict(), repository).connectInlinePreview;
  if (policy === 'originals-only') return false;
  if (policy === 'public') return true;
  return (await getRepository()).visibility === 'public';
}

async function uploadInlineCandidates(
  options: BaseVisualPreviewPublicationOptions & { octokit: PublishPullRequestVisualPreviewOptions['octokit'] },
  inlineCandidates: readonly InlineCandidate[],
  getRepository: () => Promise<GitHubPreviewRepository>,
): Promise<{ uploadedUrls: Map<number, string>; uploadFailures: Map<number, unknown> }> {
  const uploadedUrls = new Map<number, string>();
  const uploadFailures = new Map<number, unknown>();
  if (inlineCandidates.length === 0) return { uploadedUrls, uploadFailures };
  let authToken: string;
  let repositoryId: number;
  try {
    authToken = options.authToken || await resolveVisualPreviewUploadToken();
    const id = (await getRepository()).id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error('Could not determine which GitHub repository should own the visual preview attachments');
    }
    repositoryId = id;
  } catch (error) {
    for (const { assetIndex } of inlineCandidates) uploadFailures.set(assetIndex, error);
    return { uploadedUrls, uploadFailures };
  }
  const uploader = options.uploadAsset ?? uploadVisualPreviewAsset;
  for (const { assetIndex } of inlineCandidates) {
    const asset = options.evidence.assets[assetIndex];
    try {
      const uploadedUrl = await uploader({
        absolutePath: asset.absolutePath,
        authToken,
        repositoryId,
        ...(options.evidence.githubAttachmentCapacity ? { capacity: options.evidence.githubAttachmentCapacity } : {}),
      });
      const trustedUrl = trustedGitHubAttachmentUrl(uploadedUrl);
      if (!trustedUrl) throw new Error('GitHub did not return a valid visual preview attachment URL');
      uploadedUrls.set(assetIndex, trustedUrl);
    } catch (error) {
      uploadFailures.set(assetIndex, error);
    }
  }
  return { uploadedUrls, uploadFailures };
}

export interface PublishPullRequestVisualPreviewOptions extends BaseVisualPreviewPublicationOptions {
  pullRequestNumber: number;
  octokit: {
    request: <T = unknown>(endpoint: string, options: Record<string, unknown>) => Promise<T>;
  };
}

export async function publishPullRequestVisualPreviews(options: PublishPullRequestVisualPreviewOptions): Promise<void> {
  if (options.evidence.assets.length === 0) return;
  const { body, inlineUrls } = await publishMedia(options);
  // The status block, when the repository shows one, is carried over unchanged.
  const response = await writePullRequestBody<{ data: { body?: string } }>(options.octokit, {
    owner: options.owner,
    repo: options.repo,
    pullNumber: options.pullRequestNumber,
    body,
  });
  assertUploadedBodyHasNoLocalPaths(response.data.body, options.evidence);
  assertUploadedBodyContainsUrls(response.data.body!, inlineUrls);
}

export interface PublishPullRequestCommentVisualPreviewOptions extends BaseVisualPreviewPublicationOptions {
  reportDelivery?: boolean;
  /** Standalone capture only: uploads can take minutes. Reauthorize immediately
   * before exposing the resulting links on the PR, after all uploads settle. */
  beforeCommentUpdate?: () => Promise<void>;
  pullRequestNumber: number;
  octokit: {
    request: <T = unknown>(endpoint: string, options: Record<string, unknown>) => Promise<T>;
  };
  startingCommentId: number;
}

export interface PublishedVisualPreviewComment {
  allAssetsDelivered?: boolean;
  html_url: string;
  body: string;
}

export async function publishPullRequestCommentVisualPreviews(
  options: PublishPullRequestCommentVisualPreviewOptions
): Promise<PublishedVisualPreviewComment> {
  if (options.evidence.assets.length === 0) {
    throw new Error('Cannot publish an attachment comment without preview assets');
  }
  const { body, inlineUrls, originalOnlyLinks, allAssetsDelivered } = await publishMedia(options);
  await options.beforeCommentUpdate?.();
  const updatedStartingComment = await options.octokit.request<{ data: { html_url: string; body?: string } }>(
    'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}',
    {
      owner: options.owner,
      repo: options.repo,
      comment_id: options.startingCommentId,
      body,
    }
  );
  assertUploadedBodyHasNoLocalPaths(updatedStartingComment.data.body, options.evidence);
  assertUploadedBodyContainsUrls(updatedStartingComment.data.body, inlineUrls);
  if (options.reportDelivery) assertUploadedBodyContainsUrls(updatedStartingComment.data.body, originalOnlyLinks);

  return {
    ...(options.reportDelivery ? { allAssetsDelivered } : {}),
    html_url: updatedStartingComment.data.html_url,
    body: updatedStartingComment.data.body,
  };
}
