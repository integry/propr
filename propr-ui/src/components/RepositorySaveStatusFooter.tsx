import React from 'react';

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

interface RepositorySaveStatusFooterProps {
  saveStatus: SaveStatus;
  error?: string | null;
}

export const RepositorySaveStatusFooter: React.FC<RepositorySaveStatusFooterProps> = ({ saveStatus, error }) => {
  return (
    <div role="status" className="flex-none border-t border-slate-200 bg-slate-50 px-4 py-2.5 text-xs text-slate-600 [overflow-wrap:anywhere] sm:px-6">
      {saveStatus === 'saving' && (
        <span className="flex items-center gap-1.5">
          <svg className="animate-spin h-3 w-3 text-slate-400" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
          </svg>
          Saving...
        </span>
      )}
      {saveStatus === 'saved' && (
        <span className="flex items-center gap-1.5">
          <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-teal-500"></span>
          Saved
        </span>
      )}
      {saveStatus === 'error' && error && (
        <span className="flex items-center gap-1.5 text-red-700">
          <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-red-500"></span>
          {error}
        </span>
      )}
      {saveStatus === 'idle' && (
        <span className="flex items-center gap-1.5">
          <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-slate-300"></span>
          All changes saved
        </span>
      )}
    </div>
  );
};
