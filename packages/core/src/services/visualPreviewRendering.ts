import {
  trustedGitHubAttachmentUrl,
  parsePreviewArtifactV1,
  sanitizePreviewDisplayFilename,
  VISUAL_PREVIEW_CONTENT_TYPES,
  type PreviewArtifactV1,
} from '@propr/shared';
import path from 'node:path';
import type { VisualPreviewAsset, VisualPreviewEvidence } from './visualPreviewService.js';

export const VISUAL_PREVIEW_MARKER = '<!-- propr-visual-preview -->';
export const VISUAL_PREVIEW_SLOT = '<!-- propr-visual-preview-slot -->';

export interface RenderVisualPreviewOptions {
  useLocalPaths?: boolean;
  published?: PublishedVisualPreviewMetadata;
}

export interface PublishedVisualPreviewAssetInput {
  assetIndex: number;
  relativePath: string;
  githubAttachmentUrl?: string;
  managedOriginal?: PreviewArtifactV1;
  connectInline?: boolean;
  unavailableReason?: 'github-inline-failed' | 'github-authentication-failed' | 'github-inline-limit' | 'connect-original-only' | 'connect-inline-failed';
}

export interface CreatePublishedVisualPreviewMetadataOptions {
  taskId: string;
  repository: string;
  pullRequestNumber?: number;
  trustedConnectOrigin: string;
  assets: readonly PublishedVisualPreviewAssetInput[];
}

interface PublishedVisualPreviewAsset {
  assetIndex: number;
  relativePath: string;
  githubAttachmentUrl?: string;
  managedViewerUrl?: string;
  connectInlineUrl?: string;
  unavailableReason?: PublishedVisualPreviewAssetInput['unavailableReason'];
}

const publishedMetadataBrand = Symbol('PublishedVisualPreviewMetadata');

/** Opaque, validated publication data. Renderers never consume URL-shaped agent or manifest fields. */
export interface PublishedVisualPreviewMetadata {
  readonly [publishedMetadataBrand]: true;
  readonly assets: readonly PublishedVisualPreviewAsset[];
}

export { trustedGitHubAttachmentUrl } from '@propr/shared';

export function validateManagedVisualPreviewOriginal(
  original: PreviewArtifactV1,
  asset: VisualPreviewAsset,
  context: Omit<CreatePublishedVisualPreviewMetadataOptions, 'assets'>,
): PreviewArtifactV1 | undefined {
  const artifact = parsePreviewArtifactV1(original, context.trustedConnectOrigin);
  const contentType = VISUAL_PREVIEW_CONTENT_TYPES[path.extname(asset.relativePath).toLowerCase()];
  const expectedFilename = sanitizePreviewDisplayFilename(path.basename(asset.relativePath));
  return artifact && Date.parse(artifact.retentionExpiresAt) > Date.now()
    && artifact.taskId === context.taskId
    && artifact.repository === context.repository
    && artifact.pullRequestNumber === context.pullRequestNumber
    && artifact.displayFilename === expectedFilename
    && artifact.contentType === contentType
    && (asset.sizeBytes === undefined || artifact.sizeBytes === asset.sizeBytes) ? artifact : undefined;
}

export function createPublishedVisualPreviewMetadata(
  evidence: VisualPreviewEvidence,
  options: CreatePublishedVisualPreviewMetadataOptions,
): PublishedVisualPreviewMetadata {
  const seen = new Set<number>();
  const assets = options.assets.flatMap(input => {
    if (!Number.isSafeInteger(input.assetIndex) || input.assetIndex < 0 || seen.has(input.assetIndex)) return [];
    const asset = evidence.assets[input.assetIndex];
    if (!asset || input.relativePath !== asset.relativePath) return [];
    seen.add(input.assetIndex);

    const githubAttachmentUrl = trustedGitHubAttachmentUrl(input.githubAttachmentUrl);
    const trustedManagedOriginal = input.managedOriginal
      ? validateManagedVisualPreviewOriginal(input.managedOriginal, asset, options)
      : undefined;
    const connectInlineUrl = input.connectInline && !githubAttachmentUrl && asset.type === 'image'
      ? trustedManagedOriginal?.inlineUrl
      : undefined;

    return [{
      assetIndex: input.assetIndex,
      relativePath: input.relativePath,
      ...(githubAttachmentUrl ? { githubAttachmentUrl } : {}),
      ...(trustedManagedOriginal ? { managedViewerUrl: trustedManagedOriginal.viewerUrl } : {}),
      ...(connectInlineUrl ? { connectInlineUrl } : {}),
      ...(!githubAttachmentUrl && !connectInlineUrl && input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
    }];
  });
  return { [publishedMetadataBrand]: true, assets };
}

function markdownText(value: string): string {
  return value.replace(/([\\`*_[\]{}()<>#+.!|])/g, '\\$1');
}

function markdownTarget(target: string): string {
  return /[\s()]/.test(target) ? `<${target.replaceAll('>', '%3E')}>` : target;
}

function appendLocalAsset(parts: string[], asset: VisualPreviewAsset): void {
  parts.push(`### ${markdownText(asset.title)}`);
  parts.push(`![${asset.type === 'image' ? markdownText(asset.title) : ''}](${markdownTarget(asset.absolutePath)})`);
  if (asset.description) parts.push(markdownText(asset.description));
}

/** Start of the one-line link to a managed original; the published-preview reader skips lines that begin with it. */
export const MANAGED_ORIGINAL_LINK_PREFIX = '[Full-size original](';

function unavailableMessage(item: PublishedVisualPreviewAsset): string | undefined {
  switch (item.unavailableReason) {
    case 'connect-original-only':
      return 'Inline preview unavailable. Connect public image links are disabled for this repository. Open the full-size original to view the preview.';
    case 'connect-inline-failed':
      return 'Inline preview unavailable. Connect could not publish an inline image. Open the full-size original to view the preview.';
    case 'github-authentication-failed':
      return 'The preview could not be uploaded to GitHub with the available credentials.';
    case 'github-inline-failed':
      return 'The preview could not be uploaded to GitHub.';
    case 'github-inline-limit':
      return 'Inline preview unavailable. This file exceeds the GitHub attachment limit.';
  }
}

function appendPublishedAsset(
  parts: string[],
  evidence: VisualPreviewEvidence,
  item: PublishedVisualPreviewAsset,
): void {
  const asset = evidence.assets[item.assetIndex];
  if (!asset) return;
  parts.push(`### ${markdownText(asset.title)}`);
  if (item.githubAttachmentUrl) {
    // GitHub shows its video player only for a bare attachment URL on its own
    // line, the way its uploader inserts it; image markdown renders an empty <img>.
    parts.push(asset.type === 'video'
      ? item.githubAttachmentUrl
      : `![${markdownText(asset.title)}](${item.githubAttachmentUrl})`);
  }
  // Image markdown cannot play a video, so Connect inline media is images only;
  // videos rely on the managed viewer link below.
  if (item.connectInlineUrl && asset.type === 'image') {
    parts.push(`![${markdownText(asset.title)}](${markdownTarget(item.connectInlineUrl)})`);
    parts.push('Shown from ProPR Connect');
  }
  if (asset.description) parts.push(markdownText(asset.description));
  if (item.managedViewerUrl) {
    parts.push(`${MANAGED_ORIGINAL_LINK_PREFIX}${item.managedViewerUrl})`);
  }
  const message = unavailableMessage(item);
  if (message) parts.push(message);
}

function appendToolSuggestions(parts: string[], evidence: VisualPreviewEvidence): void {
  if (evidence.toolSuggestions.length === 0) return;
  parts.push('### Suggested agent tools');
  parts.push(evidence.toolSuggestions
    .map(suggestion => `- **${markdownText(suggestion.name)}:** ${markdownText(suggestion.reason)}`)
    .join('\n'));
}

function appendDisallowedTypesNotice(parts: string[], evidence: VisualPreviewEvidence): void {
  const types = evidence.disallowedTypes ?? [];
  if (types.length === 0) return;
  const noun = types.map(type => (type === 'image' ? 'image' : 'video')).join(' and ');
  parts.push('### Preview not published');
  parts.push(
    `The agent generated a ${noun} preview, but this repository's workflow (\`.propr/workflow.yml\` \`previews.types\`) `
    + `does not allow ${noun} previews, so it was discarded. Add ${types.map(type => `\`${type}\``).join(' and ')} to \`previews.types\` to publish it.`,
  );
}

function appendRestorePreviewUploadsGuidance(parts: string[]): void {
  parts.push('### Restore preview uploads');
  parts.push(
    'Add an upload token in **Settings → Visual preview uploads** or enable ProPR Connect Plus for eligible inline images. '
    + 'GitHub attachments require a user token with access to this repository.',
  );
}

export function renderVisualPreviewSection(
  evidence: VisualPreviewEvidence,
  options: RenderVisualPreviewOptions,
): string {
  const published = options.published?.[publishedMetadataBrand] === true ? options.published.assets : [];
  const localAssets = options.useLocalPaths ? evidence.assets : [];
  if (localAssets.length === 0 && published.length === 0 && evidence.toolSuggestions.length === 0
    && !evidence.disallowedTypes?.length) return '';
  const parts = [VISUAL_PREVIEW_MARKER, '## Visual preview'];

  for (const asset of localAssets) appendLocalAsset(parts, asset);
  for (const item of published) appendPublishedAsset(parts, evidence, item);
  if (published.some(item => item.unavailableReason === 'github-authentication-failed')) {
    appendRestorePreviewUploadsGuidance(parts);
  }
  appendDisallowedTypesNotice(parts, evidence);
  appendToolSuggestions(parts, evidence);
  return parts.join('\n\n');
}

export interface RenderVisualPreviewUploadFailureOptions { authenticationFailure?: boolean; }

export function renderVisualPreviewUploadFailureSection(
  evidence: VisualPreviewEvidence,
  options: RenderVisualPreviewUploadFailureOptions = {},
): string {
  const parts = [
    VISUAL_PREVIEW_MARKER,
    '## Visual preview',
    'Preview media was generated but could not be uploaded to GitHub. No preview files were committed.',
  ];
  if (options.authenticationFailure) {
    appendRestorePreviewUploadsGuidance(parts);
  }
  appendDisallowedTypesNotice(parts, evidence);
  appendToolSuggestions(parts, evidence);
  return parts.join('\n\n');
}

export function appendVisualPreviewSection(body: string, section: string): string {
  if (!section) return body.replace(VISUAL_PREVIEW_SLOT, '');
  if (body.includes(VISUAL_PREVIEW_SLOT)) return body.replace(VISUAL_PREVIEW_SLOT, section);
  return `${body.trim()}\n\n---\n\n${section}`;
}
