import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useVisualViewportFrame } from '../../hooks/useVisualViewportFrame';
import { inertOutside } from '../../utils/modalBackground';

interface AgentConfigDialogProps {
  title: string;
  headerActions?: ReactNode;
  children: ReactNode;
  formId: string;
  onClose: () => void;
  getReturnFocusFallback?: () => HTMLElement | null;
  saving?: boolean;
  submitDisabled: boolean;
  submitLabel: string;
}

export function AgentConfigDialog({
  title, headerActions, children, formId, onClose, getReturnFocusFallback, saving, submitDisabled, submitLabel,
}: AgentConfigDialogProps) {
  const dialogTitleId = useId();
  const layerRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useVisualViewportFrame(layerRef);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement;
    const restoreBackground = inertOutside(dialog);
    dialog.focus();
    return () => {
      restoreBackground();
      if (opener instanceof HTMLElement && opener.isConnected && opener.getClientRects().length > 0) opener.focus();
      else getReturnFocusFallback?.()?.focus();
    };
  }, [getReturnFocusFallback]);

  return createPortal(
    <div ref={layerRef} className="app-modal-layer fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-2 sm:p-4">
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={dialogTitleId}
        className="bg-white rounded-lg max-w-3xl w-full max-h-full sm:max-h-[min(90dvh,100%)] flex flex-col border border-gray-300 shadow-lg outline-none"
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            if (!saving) onClose();
          }
          if (event.key !== 'Tab' || event.defaultPrevented) return;
          const dialog = event.currentTarget;
          const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
            'a[href], button, input, select, textarea, summary, [tabindex]',
          )).filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length > 0);
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.shiftKey && (document.activeElement === dialog || document.activeElement === first) && last) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last && first) {
            event.preventDefault();
            first.focus();
          }
        }}>
        <div className="flex justify-between items-center gap-3 px-4 py-3 border-b border-gray-200">
          <h3 id={dialogTitleId} className="text-base font-semibold text-gray-900">
            {title}
          </h3>
          <div className="flex items-center gap-3">
            {headerActions}
            <button type="button"
              className="text-gray-500 hover:text-gray-700 text-2xl leading-none"
              onClick={onClose}
              disabled={saving}
              aria-label="Close agent configuration"
            >
              &times;
            </button>
          </div>
        </div>

        {children}

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-gray-200">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-3 py-1.5 text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-md transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            disabled={submitDisabled}
            className="px-3 py-1.5 text-sm font-medium text-white bg-primary-600 hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300 rounded-md transition-colors"
          >
            {submitLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
