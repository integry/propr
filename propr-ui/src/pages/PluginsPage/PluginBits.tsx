import { Activity, BookOpen, ChevronDown, CircleCheck, CircleDashed, MessageSquare, Puzzle, Rocket, Ticket } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PluginManifestView, PluginView } from '../../api/pluginsApi';
import { BADGES, pluginBadge } from './pluginUi';

const CATEGORY_ICONS = {
  messaging: MessageSquare, 'issue-tracking': Ticket, observability: Activity,
  deployment: Rocket, context: BookOpen, other: Puzzle,
} as const;

/** ProPR draws the icon from the plugin's category; no plugin-supplied image or markup is rendered. */
export function PluginIcon({ category }: { category?: PluginManifestView['category'] }) {
  const Icon = (category && CATEGORY_ICONS[category]) || Puzzle;
  return (
    <span aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-teal-50 text-teal-700">
      <Icon className="h-5 w-5" />
    </span>
  );
}

export function PluginStateBadge({ view }: { view: PluginView }) {
  const badge = pluginBadge(view);
  const shown = BADGES[badge];
  return (
    <span data-testid="plugin-state" data-state={badge}
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] leading-4 font-semibold uppercase tracking-wide ${shown.className}`}>
      {shown.label}
    </span>
  );
}

/** How a step is shown: expanded or collapsed to its summary, and whether it is the step to do next. */
export interface PluginStepDisplay {
  number: number;
  title: string;
  done: boolean;
  /** One line shown while the step is collapsed. */
  summary: string;
  expanded: boolean;
  /** The first step still to do: highlighted. */
  current: boolean;
  onToggle: () => void;
}

/** The DOM id of a step's heading button, which the progress summary moves focus to. */
export const pluginStepToggleId = (number: number) => `plugin-step-${number}-toggle`;

/**
 * One step of the plugin detail: a numbered heading button with its Done / Next / To do state. Collapsed, it shows
 * its one-line summary; the body stays mounted (hidden) so unsaved drafts survive collapsing.
 */
export function PluginStep({ step, children }: { step: PluginStepDisplay; children: ReactNode }) {
  const { number, title, done, summary, expanded, current, onToggle } = step;
  const id = `plugin-step-${number}`;
  const state = done ? 'Done' : current ? 'Next' : 'To do';
  return (
    <section aria-labelledby={id} data-testid="plugin-step" data-step={number} data-done={done} data-current={current} data-expanded={expanded}
      className={`ledger-panel p-4 sm:p-5 ${current ? 'ring-2 ring-teal-600' : ''}`}>
      <h2 id={id} className="text-base font-semibold text-slate-900">
        <button type="button" id={pluginStepToggleId(number)} aria-expanded={expanded} aria-controls={`${id}-body`} onClick={onToggle}
          className="flex min-h-11 w-full items-center gap-2 text-left sm:min-h-0">
          {done ? <CircleCheck aria-hidden="true" className="h-5 w-5 shrink-0 text-teal-700" /> : <CircleDashed aria-hidden="true" className={`h-5 w-5 shrink-0 ${current ? 'text-teal-700' : 'text-slate-400'}`} />}
          <span>{number}. {title}</span>
          <span className={`text-xs font-medium ${done ? 'text-teal-800' : current ? 'rounded bg-teal-50 px-1.5 py-0.5 text-teal-800' : 'text-slate-500'}`}>{state}</span>
          <span aria-hidden="true" className="ml-auto flex shrink-0 items-center gap-1 text-xs font-medium text-teal-700">
            {expanded ? 'Hide' : done ? 'Edit' : 'Show'}
            <ChevronDown className={`h-4 w-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </span>
        </button>
      </h2>
      {!expanded && <p data-testid="plugin-step-summary" className="mt-1 pl-7 text-sm text-slate-600 [overflow-wrap:anywhere]">{summary}</p>}
      <div id={`${id}-body`} hidden={!expanded} className="mt-3 space-y-3 text-sm text-slate-700">{children}</div>
    </section>
  );
}

/** A manifest link: only `https` URLs reach this component. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="break-all font-medium text-teal-700 underline hover:text-teal-800">{children}</a>;
}
