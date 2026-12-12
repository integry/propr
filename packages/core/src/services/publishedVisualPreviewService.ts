import { trustedGitHubAttachmentUrl, VISUAL_PREVIEW_MARKER } from './visualPreviewService.js';
import { MANAGED_ORIGINAL_LINK_PREFIX } from './visualPreviewRendering.js';

const MAX_PREVIEW_ASSETS = 8;
/** The current link line, and the one published before it was shortened. */
const MANAGED_ORIGINAL_LINK_PREFIXES = [MANAGED_ORIGINAL_LINK_PREFIX, '[View the full-resolution original in ProPR Connect]('];

export type { PublishedVisualPreview } from '@propr/shared';
import type { PublishedVisualPreview } from '@propr/shared';

function unescapeMarkdownText(value: string): string {
  return value.replace(/\\([\\`*_[\]{}()<>#+.!|])/g, '$1');
}

const IMAGE_MEDIA_LINE = /^!\[([^\]]*)\]\((https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9_-]+)\)$/;
const VIDEO_MEDIA_LINE = /^(https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9_-]+)$/;

/**
 * Read the media line under a preview heading. Videos are published as a bare
 * attachment URL so GitHub renders its player; bodies published before that
 * embedded them as image markdown with empty alt text.
 */
function parsePublishedMediaLine(line: string): Pick<PublishedVisualPreview, 'type' | 'url'> | null {
  const imageMedia = IMAGE_MEDIA_LINE.exec(line);
  if (imageMedia) {
    const url = trustedGitHubAttachmentUrl(imageMedia[2]);
    return url ? { type: imageMedia[1].trim() ? 'image' : 'video', url } : null;
  }
  const videoMedia = VIDEO_MEDIA_LINE.exec(line.trim());
  const url = videoMedia ? trustedGitHubAttachmentUrl(videoMedia[1]) : null;
  return url ? { type: 'video', url } : null;
}

function isGeneratedNoticeLine(line: string): boolean {
  return MANAGED_ORIGINAL_LINK_PREFIXES.some(prefix => line.startsWith(prefix))
    || line.startsWith('The GitHub inline attachment could not be published')
    || line.startsWith('The preview could not be uploaded to GitHub');
}

/**
 * Extract only the hosted media emitted by renderVisualPreviewSection. The
 * strict GitHub attachment allowlist keeps PR-authored Markdown from becoming
 * an arbitrary media source in downstream operator UIs.
 */
export function parsePublishedVisualPreviews(body: unknown): PublishedVisualPreview[] {
  if (typeof body !== 'string') return [];
  const markerIndex = body.lastIndexOf(VISUAL_PREVIEW_MARKER);
  if (markerIndex < 0) return [];

  const lines = body.slice(markerIndex + VISUAL_PREVIEW_MARKER.length).split(/\r?\n/);
  const previews: PublishedVisualPreview[] = [];
  for (let index = 0; index < lines.length && previews.length < MAX_PREVIEW_ASSETS; index += 1) {
    if (!lines[index].startsWith('### ')) continue;
    const title = unescapeMarkdownText(lines[index].slice(4).trim()).slice(0, 120);
    let mediaIndex = index + 1;
    while (mediaIndex < lines.length && !lines[mediaIndex].trim()) mediaIndex += 1;
    const media = title ? parsePublishedMediaLine(lines[mediaIndex] || '') : null;
    if (!media) continue;

    const descriptionLines: string[] = [];
    let descriptionIndex = mediaIndex + 1;
    while (descriptionIndex < lines.length && !lines[descriptionIndex].startsWith('### ')) {
      const line = lines[descriptionIndex];
      if (!isGeneratedNoticeLine(line)) descriptionLines.push(line);
      descriptionIndex += 1;
    }
    const description = unescapeMarkdownText(descriptionLines.join(' ').replace(/\s+/g, ' ').trim()).slice(0, 300);
    previews.push({
      type: media.type,
      title,
      ...(description ? { description } : {}),
      url: media.url,
    });
    index = descriptionIndex - 1;
  }
  return previews;
}
