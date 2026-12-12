import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';
import { useVisualViewportFrame } from '../../hooks/useVisualViewportFrame';
import { inertOutside } from '../../utils/modalBackground';

interface AgentConfirmDialogProps {
  title: string;
  children: React.ReactNode;
  confirmLabel: string;
  /** Label of the button that closes the dialog without acting. */
  cancelLabel?: string;
  /** Red for destructive or irreversible choices, teal otherwise. */
  tone?: 'primary' | 'danger';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const TONE_CLASSES = {
  primary: 'bg-teal-600 hover:bg-teal-700 focus-visible:ring-teal-600',
  danger: 'bg-red-600 hover:bg-red-700 focus-visible:ring-red-600',
} as const;

/**
 * A centered confirmation for run actions; Escape cancels. While open it takes
 * focus, keeps Tab inside it and makes the page behind it inert (desktop
 * window controls stay usable), then hands focus back to whatever opened it.
 */
export const AgentConfirmDialog: React.FC<AgentConfirmDialogProps> = ({
  title, children, confirmLabel, cancelLabel = 'Cancel', tone = 'primary', busy = false, onConfirm, onCancel,
}) => {
  const titleId = useId();
  const layerRef = useRef<HTMLDivElement>(null);
  useVisualViewportFrame(layerRef);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef(onCancel);
  const busyRef = useRef(busy);
  useEffect(() => {
    cancelRef.current = onCancel;
    busyRef.current = busy;
  }, [busy, onCancel]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Desktop window controls stay usable; the rest of the app is inert.
    const restoreBackground = dialogRef.current ? inertOutside(dialogRef.current) : undefined;
    (dialogRef.current?.querySelector<HTMLElement>('button:not(:disabled)') ?? dialogRef.current)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!busyRef.current) cancelRef.current();
        return;
      }
      if (event.key !== 'Tab' || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) { event.preventDefault(); dialog.focus(); return; }
      const active = document.activeElement;
      if (!dialog.contains(active)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
      else if (event.shiftKey && (active === first || active === dialog)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      restoreBackground?.();
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  return createPortal(
    <div ref={layerRef} className="app-modal-layer fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-3 sm:p-4 data-[visual-viewport=clipped]:p-1">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="max-h-full w-full min-w-0 max-w-md overflow-y-auto overscroll-contain rounded-xl border border-hairline bg-white shadow-xl outline-none [overflow-wrap:anywhere]">
        <div className="px-5 py-4">
          <h2 id={titleId} className="text-base font-semibold tracking-tight text-ink">{title}</h2>
          <div className="mt-2 text-sm text-slate-600">{children}</div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-hairline bg-slate-50 px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="ledger-control max-w-full px-3 py-1.5 text-sm font-medium hover:bg-slate-50 touch:min-h-11"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`inline-flex max-w-full items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:opacity-60 touch:min-h-11 ${TONE_CLASSES[tone]}`}
          >
            {busy && <Loader2 className="h-3.5 w-3.5 flex-none animate-spin" aria-hidden="true" />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
};

export default AgentConfirmDialog;
