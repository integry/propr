import { savedSelectionLabel } from '../../utils/accountGroupLabel';

export default function UnavailableSelectionOption({ value, options, label }: {
  value?: string | null; options: readonly { value: string }[]; label?: string;
}) {
  if (!value || options.some(option => option.value === value)) return null;
  return <option value={value} disabled>{label ?? savedSelectionLabel(value)} (unavailable)</option>;
}
