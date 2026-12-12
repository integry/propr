import { useEffect, useId, useRef, useState } from 'react';
import { Columns3 } from 'lucide-react';
import { OPTIONAL_TASK_COLUMNS, type TaskColumnSettings } from './useTaskColumns';

/** A disclosure, not a modal: Tab can leave the column options in either direction. */
export function ColumnPicker({ columns, toggle, reset }: TaskColumnSettings) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <div
      className="task-column-picker relative ml-auto flex-none"
      ref={container}
      onKeyDown={event => {
        if (open && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(value => !value)}
        className="ledger-control flex min-h-10 items-center gap-2 px-3 text-sm font-medium hover:bg-slate-50 aria-expanded:border-teal-600 touch:min-h-11"
      >
        <Columns3 aria-hidden="true" size={16} className="text-muted" />
        Columns
      </button>
      {open && (
        <div
          id={id}
          role="group"
          aria-label="Task columns"
          className="absolute right-0 top-full z-50 mt-1 max-h-[50dvh] w-48 overflow-auto rounded-lg border border-hairline bg-white p-1 text-sm text-ink shadow-lg"
        >
          {OPTIONAL_TASK_COLUMNS.map(column => (
            <label key={column} className="flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-slate-50 has-[:focus-visible]:bg-teal-50 touch:min-h-11">
              <input
                type="checkbox"
                checked={columns.includes(column)}
                onChange={() => toggle(column)}
                className="h-4 w-4 accent-teal-600"
              />
              {column === 'Repo' ? 'Repository' : column}
            </label>
          ))}
          <button
            type="button"
            onClick={() => { reset(); close(); }}
            className="mt-1 min-h-9 w-full border-t border-hairline px-2 text-left font-medium text-teal-700 hover:underline focus-visible:outline-teal-600 touch:min-h-11"
          >
            Restore defaults
          </button>
        </div>
      )}
    </div>
  );
}
