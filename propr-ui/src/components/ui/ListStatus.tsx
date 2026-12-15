import { Ban, Circle, CircleAlert, CircleCheck, CirclePause, CircleX, Clock3, FileText, GitMerge, LoaderCircle } from 'lucide-react';

// Workflow adapters choose the meaning and keep their own wording where it differs.
const styles = {
  completed: [CircleCheck, 'text-emerald-700'],
  merged: [GitMerge, 'text-teal-700'],
  failed: [CircleX, 'text-red-700'],
  cancelled: [Ban, 'text-slate-600'],
  running: [LoaderCircle, 'text-blue-700'],
  pending: [Clock3, 'text-violet-700'],
  paused: [CirclePause, 'text-amber-800'],
  cancelling: [LoaderCircle, 'text-amber-800'],
  attention: [CircleAlert, 'text-amber-800'],
  draft: [FileText, 'text-slate-600'],
  neutral: [Circle, 'text-slate-600'],
} as const;

export type ListStatusKind = keyof typeof styles;

interface ListStatusProps {
  kind: ListStatusKind;
  label?: string;
  'data-testid'?: string;
  'data-state'?: string;
}

export function ListStatus({ kind, label = kind[0].toUpperCase() + kind.slice(1), ...props }: ListStatusProps) {
  const [Icon, color] = styles[kind] ?? styles.neutral;
  return (
    <span {...props} className={`inline-flex max-w-full items-center gap-1.5 whitespace-nowrap text-xs font-medium ${color}`} title={label}>
      <Icon aria-hidden="true" size={15} strokeWidth={2.2}
        data-testid={kind === 'merged' ? 'status-merged-icon' : undefined}
        className={Icon === LoaderCircle ? 'shrink-0 motion-safe:animate-spin' : 'shrink-0'} />
      <span className="truncate">{label}</span>
    </span>
  );
}
