import { useState } from 'react';
import { Film } from 'lucide-react';
import { isNotificationPreviewEligible, trustedApplicationPreviewMediaUrl, trustedPreviewMedia, type Notification } from '@propr/shared';
import { PreviewImage, PreviewVideo } from '../../components/PreviewMedia';

function matchesPreviewRepository(event: Notification, url: string): boolean {
  const trusted = trustedApplicationPreviewMediaUrl(url);
  if (!trusted || event.target.type === 'system_failure') return false;
  const parts = trusted.split('/');
  if (`${parts[4]}/${parts[5]}`.trim().toLowerCase() !== event.target.repository.trim().toLowerCase()) return false;
  const prNumber = event.target.type === 'task' || event.target.type === 'review' || event.target.type === 'pull_request' ? event.target.prNumber : undefined;
  return parts[3] !== 'pulls' || prNumber === undefined || parts[6] === String(prNumber);
}

/** Only the existing application-authorized projection may load inline here.
 * No Markdown discovery, arbitrary URL fetching or cross-origin media request. */
export function FeedPreview({ events }: { events: readonly Notification[] }) {
  const match = events.flatMap(event => isNotificationPreviewEligible(event)
    ? trustedPreviewMedia(event.previewMedia).filter(preview => matchesPreviewRepository(event, preview.url)).map(preview => ({ event, preview }))
    : [])[0];
  return match ? <FeedMedia key={match.preview.url} {...match} historical={match.event.id !== events[0]?.id} /> : null;
}

function FeedMedia({ event, preview, historical }: {
  event: Notification; preview: ReturnType<typeof trustedPreviewMedia>[number]; historical: boolean;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const [playing, setPlaying] = useState(false);
  if (unavailable) return null;
  return (
    <figure aria-label="Published visual previews" className="mt-3 overflow-hidden rounded-lg border border-hairline bg-slate-50">
      {preview.type === 'image'
        ? <PreviewImage preview={preview} className="block max-h-80 w-full bg-slate-50 object-contain" onUnavailable={() => setUnavailable(true)} />
        : playing
          ? <PreviewVideo preview={preview} className="block max-h-80 w-full bg-slate-900 object-contain" />
          : <button type="button" onClick={() => setPlaying(true)} className="flex min-h-20 w-full items-center justify-center gap-2 bg-slate-100 px-3 text-sm font-medium text-slate-700 hover:bg-slate-200 focus-visible:outline-teal-500" aria-label={`Show video preview: ${preview.title}`}>
            <Film className="h-5 w-5" aria-hidden="true" /> Show video preview
          </button>}
      <figcaption className="flex flex-wrap gap-1 border-t border-hairline px-3 py-2 text-xs text-muted">
        {historical && <span className="font-medium">Earlier update · {event.title} · </span>}
        <span className="min-w-0 [overflow-wrap:anywhere]">{preview.title}</span>
      </figcaption>
    </figure>
  );
}
