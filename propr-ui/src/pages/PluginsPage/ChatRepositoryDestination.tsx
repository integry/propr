import type { SettingChoice } from './usePluginSettingChoices';

/** A deleted destination stays on the draft so editing a different setting cannot silently route it to Default. */
export function ChatRepositoryDestination({ options, rawValue, fallback, label, className, disabled, onChange }: {
  options: SettingChoice[]; rawValue: string; fallback: string; label: string; className: string; disabled: boolean; onChange: (value: string) => void;
}) {
  const value = rawValue.trim().toLowerCase() || fallback;
  return <select value={value} aria-label={label} className={className} disabled={disabled} onChange={event => onChange(event.target.value)}>
    {!options.some(option => option.value === value) && <option value={value} disabled>Unavailable destination</option>}
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>;
}
