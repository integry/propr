import React from 'react';
import { Gauge } from 'lucide-react';
import { loadUsageShown } from './agentTankUsageShown';

const PlaceholderBar: React.FC = () => (
  <span className="block h-1.5 w-14 animate-pulse rounded-full bg-slate-200" aria-hidden="true" />
);

/** The Usage heading with a light placeholder in place of the rows, per layout. */
export const UsageLoadingPlaceholder: React.FC<{ layout: 'panel' | 'summary' | 'rows'; className: string }> = ({
  layout, className,
}) => {
  if (!loadUsageShown()) return null;
  if (layout === 'summary') {
    return (
      <div className={`flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-sm text-slate-700 ${className}`} data-testid="usage-loading" aria-busy="true">
        <Gauge className="h-5 w-5 flex-none text-slate-500" aria-hidden="true" />
        <span className="flex-none font-medium">API &amp; quota usage</span>
        <span className="ml-auto"><PlaceholderBar /></span>
      </div>
    );
  }
  if (layout === 'rows') {
    return (
      <div className={`px-4 pt-2 pb-1 ${className}`} data-testid="usage-loading" aria-busy="true">
        <div className="mb-1 flex min-w-0 items-center gap-2">
          <span className="flex-none text-[11px] uppercase font-bold tracking-wider text-slate-400">Usage</span>
          <span className="ml-auto"><PlaceholderBar /></span>
        </div>
      </div>
    );
  }
  return (
    <div className={`px-4 pt-4 pb-3 ${className}`} data-testid="usage-loading" aria-busy="true">
      <div className="mb-2 flex items-center">
        <span className="text-[11px] uppercase font-bold tracking-wider text-slate-400">Usage</span>
      </div>
      <div className="space-y-2 py-1" aria-hidden="true">
        {[0, 1].map(row => (
          <div key={row} className="flex items-center gap-2">
            <span className="h-3.5 w-3.5 flex-none animate-pulse rounded-full bg-slate-200" />
            <span className="h-2 w-16 animate-pulse rounded bg-slate-200" />
            <span className="ml-auto"><PlaceholderBar /></span>
          </div>
        ))}
      </div>
      <span className="sr-only">Loading usage…</span>
    </div>
  );
};
