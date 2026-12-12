import React, { useEffect, useState, useCallback } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { X, Undo2, CheckCircle, AlertCircle, Info, AlertTriangle } from 'lucide-react';
import { Toast, ToastContext } from './useToast';

const ToastItem: React.FC<{ toast: Toast; onRemove: () => void }> = ({ toast, onRemove }) => {
  const reduceMotion = useReducedMotion();
  useEffect(() => {
    if (toast.duration !== Infinity) {
      const timer = setTimeout(onRemove, toast.duration || 5000);
      return () => clearTimeout(timer);
    }
  }, [toast.duration, onRemove]);

  const icons = {
    success: <CheckCircle size={18} aria-hidden="true" className="flex-none text-green-500" />,
    error: <AlertCircle size={18} aria-hidden="true" className="flex-none text-red-500" />,
    info: <Info size={18} aria-hidden="true" className="flex-none text-blue-500" />,
    warning: <AlertTriangle size={18} aria-hidden="true" className="flex-none text-amber-700" />,
    undo: <Undo2 size={18} aria-hidden="true" className="flex-none text-teal-700" />
  };

  const backgrounds = {
    success: 'bg-green-50 border-green-200',
    error: 'bg-red-50 border-red-200',
    info: 'bg-blue-50 border-blue-200',
    warning: 'bg-amber-50 border-amber-200',
    undo: 'bg-white border-hairline'
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: reduceMotion ? 0 : 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduceMotion ? 0 : 0.15 }}
      className={`pointer-events-auto flex max-w-full flex-none items-center gap-2 rounded-xl border py-2 pl-3 pr-2 shadow-md ${backgrounds[toast.type]}`}
    >
      {icons[toast.type]}
      <span className="min-w-0 flex-1 text-sm text-ink [overflow-wrap:anywhere]">{toast.message}</span>

      {toast.type === 'undo' && toast.onUndo && (
        <button
          type="button"
          onClick={() => {
            toast.onUndo?.();
            onRemove();
          }}
          className="flex-none rounded-lg px-2 py-1 text-sm font-semibold text-teal-700 transition-colors hover:bg-teal-50 touch:min-h-11"
        >
          Undo
        </button>
      )}

      <button
        type="button"
        aria-label="Dismiss message"
        onClick={onRemove}
        className="inline-flex h-8 w-8 flex-none items-center justify-center rounded-lg text-muted transition-colors hover:bg-white/70 hover:text-ink touch:h-11 touch:w-11"
      >
        <X size={16} aria-hidden="true" />
      </button>
    </motion.div>
  );
};

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const addToast = useCallback((toast: Omit<Toast, 'id'>) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    setToasts(prev => [...prev, { ...toast, id }]);
    return id;
  }, []);

  const removeToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={{ addToast, removeToast }}>
      {children}

      {/* The stack clears the phone nav and voice launcher. Only a visible
          message, not the empty part of the stack, intercepts taps. */}
      <div
        aria-live="polite"
        aria-relevant="additions"
        className="pointer-events-none fixed bottom-[calc(var(--mobile-bottom-navigation-height)+var(--floating-launcher-clearance)+0.25rem)] right-1 z-50 flex max-h-[50dvh] w-[calc(100%-0.5rem)] max-w-sm flex-col items-end gap-2 overflow-y-auto overscroll-contain p-2 md:bottom-[calc(var(--floating-launcher-clearance)+0.5rem)] md:right-2"
      >
        <AnimatePresence mode="popLayout">
          {toasts.map(toast => (
            <ToastItem
              key={toast.id}
              toast={toast}
              onRemove={() => removeToast(toast.id)}
            />
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
};

export default ToastProvider;
