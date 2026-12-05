import React, { useEffect, useRef } from 'react';
import { AlertTriangle, XCircle } from 'lucide-react';
import type { PlanPreflightFinding, PlanPreflightFindings } from '../../api/planIssuesApi';
import type { usePlanPreflightPrompt } from './usePlanPreflightPrompt';

interface PlanPreflightDialogProps {
  /** The refused start's findings; the dialog is open while set. */
  preflight: PlanPreflightFindings | null;
  onClose: () => void;
  onStartAnyway: () => void;
}

function FindingList({ title, findings, tone }: { title: string; findings: PlanPreflightFinding[]; tone: 'error' | 'warning' }) {
  if (!findings.length) return null;
  const Icon = tone === 'error' ? XCircle : AlertTriangle;
  const iconClass = tone === 'error' ? 'text-red-500' : 'text-amber-500';
  return (
    <section className="mt-4" data-testid={`plan-preflight-${tone}s`}>
      <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">{title} ({findings.length})</h4>
      <ul className="mt-2 space-y-2">
        {findings.map((finding, index) => (
          <li key={`${finding.code}-${finding.issueNumber ?? 'plan'}-${index}`} className="flex items-start gap-2 text-sm text-gray-700">
            <Icon size={16} className={`mt-0.5 flex-shrink-0 ${iconClass}`} aria-hidden="true" />
            <span className="flex min-w-0 flex-col items-start gap-0.5 break-words">
              <code className="max-w-full truncate rounded bg-gray-100 px-1 py-0.5 text-xs text-gray-600">{finding.code}</code>
              <span>{finding.message}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Lists why an epic or auto-merge start was refused (errors) and what else the preflight noticed
 * (warnings), and offers to start anyway; the server records that acknowledgement in the plan history.
 */
export const PlanPreflightDialog: React.FC<PlanPreflightDialogProps> = ({ preflight, onClose, onStartAnyway }) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const isOpen = preflight !== null;

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', handleKeyDown);
    dialogRef.current?.focus();
    return () => {
      document.body.style.overflow = '';
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!preflight) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-lg border border-gray-300 bg-white shadow-lg"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="plan-preflight-title"
        data-testid="plan-preflight-dialog"
      >
        <div className="overflow-y-auto p-6">
          <div className="flex items-start gap-4">
            <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-red-100">
              <AlertTriangle className="h-5 w-5 text-red-500" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 id="plan-preflight-title" className="mb-1 text-lg font-semibold text-gray-900">Plan not ready to run unattended</h3>
              <p className="text-sm text-gray-600">
                The preflight found problems with this start, so nothing was started. Fix them, or start anyway; starting anyway is recorded in the plan history.
              </p>
              <FindingList title="Errors" findings={preflight.errors} tone="error" />
              <FindingList title="Warnings" findings={preflight.warnings} tone="warning" />
            </div>
          </div>
        </div>
        <div className="flex justify-end gap-3 rounded-b-lg border-t border-gray-200 bg-gray-50 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-transparent px-4 py-2 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-100"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onStartAnyway}
            className="rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-amber-600"
          >
            Start anyway
          </button>
        </div>
      </div>
    </div>
  );
};

export default PlanPreflightDialog;

/** The dialog bound to a usePlanPreflightPrompt state. */
export const PlanPreflightPromptDialog: React.FC<{ prompt?: ReturnType<typeof usePlanPreflightPrompt> }> = ({ prompt }) => (
  prompt ? <PlanPreflightDialog preflight={prompt.prompt?.preflight ?? null} onClose={prompt.dismiss} onStartAnyway={() => { void prompt.confirm(); }} /> : null
);
