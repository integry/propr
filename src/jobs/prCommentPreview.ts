import { UnrecoverableError } from 'bullmq';
import type { CommentJobData, VisualPreviewSettings } from '@propr/core';

type PreviewJobData = Pick<CommentJobData, 'commandMode' | 'commandMeta'>;

/** `/preview` runs the agent for evidence only: nothing it leaves in the worktree is committed. */
export function isPreviewRun(data: Pick<CommentJobData, 'commandMode'>): boolean {
    return data.commandMode === 'preview';
}

/** The request the agent gets for `/preview`: a fixed prompt plus whatever the comment added. */
export function previewRequestText(data: PreviewJobData): string {
    const meta = data.commandMeta?.mode === 'preview' ? data.commandMeta : undefined;
    return [
        `Generate a visual preview${meta?.mediaType ? ` (${meta.mediaType})` : ''} of this pull request.`,
        'Show the user-visible changes already on this branch, compared with its base. This is an explicit request to generate previews for existing changes. Do not change the implementation: nothing except the preview evidence is kept, and nothing is committed. If the changes cannot be seen by a user, say so instead of capturing an unrelated screen.',
        meta?.instructions,
    ].filter(Boolean).join('\n\n');
}

/** The run's request: the preview prompt for `/preview`, otherwise the ordinary request text. */
export function runRequestText(data: PreviewJobData, ordinary: string): string {
    return isPreviewRun(data) ? previewRequestText(data) : ordinary;
}

/** Steps that only make sense for a run that will commit to the branch. */
export async function unlessPreviewRun(data: PreviewJobData, step: () => Promise<unknown>): Promise<void> {
    if (!isPreviewRun(data)) await step();
}

/** The run's preview settings, narrowed to the format the comment asked for. */
export function previewRunSettings(data: PreviewJobData, settings: VisualPreviewSettings): VisualPreviewSettings {
    if (!isPreviewRun(data)) return settings;
    if (!settings.enabled) throw new UnrecoverableError('Visual previews are disabled for this repository or by its workflow.');
    const mediaType = data.commandMeta?.mode === 'preview' ? data.commandMeta.mediaType : undefined;
    if (!mediaType) return settings;
    if (!(settings.requestableTypes ?? ['image', 'video']).includes(mediaType)) {
        throw new UnrecoverableError(`The repository workflow does not allow ${mediaType} previews.`);
    }
    return { ...settings, types: [mediaType] };
}
