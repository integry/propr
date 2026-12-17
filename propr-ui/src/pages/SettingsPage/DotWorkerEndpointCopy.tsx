import { useState } from 'react';
import { Copy } from 'lucide-react';

export function DotWorkerEndpointCopy({ endpoint }: { endpoint: string }) {
  const [feedback, setFeedback] = useState<{ endpoint: string; text: string }>();
  const currentFeedback = feedback?.endpoint === endpoint ? feedback.text : '';
  return (
    <div className="mt-1.5 min-w-0 space-y-1">
      <code className="block min-w-0 select-all rounded bg-slate-100 px-2 py-1 text-slate-800 [overflow-wrap:anywhere]">{endpoint}</code>
      <button type="button" aria-label="Copy Dot MCP URL"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(endpoint);
            setFeedback({ endpoint, text: 'Dot MCP URL copied.' });
          } catch {
            setFeedback({ endpoint, text: 'Could not copy the URL. Select it to copy it manually.' });
          }
        }}
        className="inline-flex min-h-11 items-center gap-1.5 rounded font-medium text-primary-700 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600">
        <Copy className="size-3.5" aria-hidden="true" /> Copy URL
      </button>
      <p role="status" className={currentFeedback ? 'text-slate-600' : 'sr-only'}>{currentFeedback}</p>
    </div>
  );
}
