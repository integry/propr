import { useState } from 'react';
import { Copy } from 'lucide-react';

export function DotWorkerEndpointCopy({ endpoint }: { endpoint: string }) {
  const [feedback, setFeedback] = useState<{ endpoint: string; text: string }>();
  const currentFeedback = feedback?.endpoint === endpoint ? feedback.text : '';
  return (
    <div className="mt-1 min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <code className="min-w-0 flex-[1_1_10rem] select-all rounded bg-slate-100 px-2 py-1.5 text-slate-800 [overflow-wrap:anywhere]">{endpoint}</code>
        <button type="button" aria-label="Copy Dot MCP URL"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(endpoint);
              setFeedback({ endpoint, text: 'Dot MCP URL copied.' });
            } catch {
              setFeedback({ endpoint, text: 'Could not copy the URL. Select it to copy it manually.' });
            }
          }}
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded px-1 font-medium text-primary-700 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600">
          <Copy className="size-3.5" aria-hidden="true" /> Copy
        </button>
      </div>
      <p role="status" className={currentFeedback ? 'text-slate-600' : 'sr-only'}>{currentFeedback}</p>
    </div>
  );
}
