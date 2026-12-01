import {
  redactVisualPreviewPaths,
  validateManagedVisualPreviewOriginal,
  type CreatePublishedVisualPreviewMetadataOptions,
  type PublishedVisualPreviewMetadata,
  type VisualPreviewEvidence,
} from '@propr/core';
import type { ManagedVisualPreviewAssetResult } from './managedVisualPreviewStorage.js';

export function publicPreviewText(text: string, evidence: VisualPreviewEvidence): string {
  for (const asset of evidence.assets) {
    if (/^https:\/\//.test(asset.absolutePath)) continue;
    for (const local of [asset.absolutePath, encodeURI(asset.absolutePath), encodeURIComponent(asset.absolutePath)]) {
      text = text.replaceAll(local, '[local preview omitted]');
    }
  }
  return redactVisualPreviewPaths(text);
}


/** Check finalized ownership and retention before creating any public derivative. */
export function publishedOriginal(
  result: ManagedVisualPreviewAssetResult | undefined,
  asset: VisualPreviewEvidence['assets'][number],
  context: Omit<CreatePublishedVisualPreviewMetadataOptions, 'assets'>,
) {
  return result?.stored && result.version === 1 && result.relativePath === asset.relativePath
    ? validateManagedVisualPreviewOriginal(result.artifact, asset, context)
    : undefined;
}

function originalUnavailableText(result: ManagedVisualPreviewAssetResult | undefined): string {
  const code = result?.stored === false ? result.code : undefined;
  if (code === 'quota_exceeded') return 'Original unavailable. Managed storage quota exceeded.';
  if (code === 'plus_required') return 'Original unavailable. Managed storage requires ProPR Connect Plus.';
  if (code === 'disabled') return 'Original unavailable. Connect managed storage is disabled.';
  return 'Original unavailable. Managed storage is unavailable or the upload has expired.';
}

export function publicEvidenceForPublication(
  evidence: VisualPreviewEvidence,
  metadata: PublishedVisualPreviewMetadata,
  originalsByIndex: ReadonlyMap<number, ManagedVisualPreviewAssetResult>,
): VisualPreviewEvidence {
  return {
    ...evidence,
    assets: evidence.assets.map((asset, assetIndex) => {
      const original = originalsByIndex.get(assetIndex);
      const published = metadata.assets.find(item => item.assetIndex === assetIndex);
      const notes = asset.description ? [asset.description] : [];
      if (!published?.managedViewerUrl && (original || evidence.originalCapacity?.source === 'managed-storage')) {
        notes.push(originalUnavailableText(original));
      }
      return {
        ...asset,
        title: publicPreviewText(asset.title, evidence),
        description: notes.length ? publicPreviewText(notes.join('\n\n'), evidence) : undefined,
      };
    }),
    toolSuggestions: evidence.toolSuggestions.map(suggestion => ({
      name: publicPreviewText(suggestion.name, evidence),
      reason: publicPreviewText(suggestion.reason, evidence),
    })),
  };
}
