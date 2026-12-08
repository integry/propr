import React from 'react';
import type { EpicOnComplete } from '../../api/plannerTypes';

/** The plan's epic finalization policy: what happens to the epic PR once every issue of the epic is done. */
const EPIC_ON_COMPLETE_OPTIONS: ReadonlyArray<{ value: EpicOnComplete; label: string; description: string }> = [
  { value: 'none', label: 'Leave as draft', description: 'The epic PR stays a draft; finish it by hand.' },
  { value: 'review', label: 'Mark ready for review', description: 'The epic PR is marked ready for review, so CI runs on it, and Ultrafix starts on it. When Ultrafix reaches its goal, you are notified that it is ready to merge.' },
  { value: 'merge', label: 'Merge when Ultrafix passes', description: 'The epic PR is marked ready for review and Ultrafix starts on it. When Ultrafix reaches its goal, ProPR merges it once its checks pass.' },
];

export const EpicOnCompleteControl: React.FC<{
  value: EpicOnComplete;
  onChange?: (value: EpicOnComplete) => void;
  disabled?: boolean;
}> = ({ value, onChange, disabled = false }) => {
  const selected = EPIC_ON_COMPLETE_OPTIONS.find(option => option.value === value) ?? EPIC_ON_COMPLETE_OPTIONS[0];
  return (
    <label className="flex flex-col gap-1 text-xs sm:text-sm text-slate-700" data-testid="epic-on-complete-control">
      <span>When the epic completes</span>
      <select
        aria-label="When the epic completes"
        value={selected.value}
        onChange={(event) => onChange?.(event.target.value as EpicOnComplete)}
        disabled={disabled}
        title={selected.description}
        className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
      >
        {EPIC_ON_COMPLETE_OPTIONS.map(option => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      <span className="text-[11px] text-slate-500">{selected.description}</span>
    </label>
  );
};
