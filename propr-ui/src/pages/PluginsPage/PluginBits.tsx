import { Activity, BookOpen, ChevronDown, CircleCheck, CircleDashed, MessageSquare, Puzzle, Rocket, Ticket, Webhook } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PluginManifestView, PluginView } from '../../api/pluginsApi';
import { pluginStepToggleId } from './pluginSteps';
import { BADGES, CATEGORY_LABELS, pluginBadge } from './pluginUi';
import cloudflareMark from './marks/cloudflare.png';
import discordMark from './marks/discord.png';
import jiraMark from './marks/jira.png';
import linearMark from './marks/linear.png';
import notionMark from './marks/notion.png';
import sentryMark from './marks/sentry.png';
import slackMark from './marks/slack.png';
import teamsMark from './marks/teams.png';
import vercelMark from './marks/vercel.png';

const PROVIDER_MARKS = new Map([
  ['cloudflare', cloudflareMark], ['discord', discordMark], ['jira', jiraMark], ['linear', linearMark],
  ['notion', notionMark], ['sentry', sentryMark], ['slack', slackMark], ['teams', teamsMark], ['vercel', vercelMark],
]);

const CATEGORY_ICONS = {
  messaging: MessageSquare, 'issue-tracking': Ticket, observability: Activity,
  deployment: Rocket, context: BookOpen, other: Puzzle,
} as const;

/** Render only ProPR-bundled provider images; never load manifest image markup or URLs. */
export function PluginMark({ id }: { id: string }) {
  const logo = PROVIDER_MARKS.get(id);
  const size = id === 'slack' ? 20 : 24;
  const Fallback = id === 'webhooks' ? Webhook : Puzzle;
  return (
    <span aria-hidden="true" data-testid="plugin-mark" data-brand={logo ? id : undefined}
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600">
      {logo ? <img src={logo} alt="" width={size} height={size} className="object-contain" />
        : <Fallback className="h-5 w-5" />}
    </span>
  );
}

export function PluginProviderName({ id, name }: { id: string; name: string }) {
  return <>{name}{id === 'cloudflare' && <sup aria-hidden="true" className="ml-0.5">®</sup>}</>;
}

const ATTRIBUTIONS = new Map([
  ['cloudflare', 'Cloudflare and the Cloudflare logo are trademarks and/or registered trademarks of Cloudflare, Inc. in the United States and other jurisdictions.'],
  ['teams', 'Microsoft and Microsoft Teams are trademarks of the Microsoft group of companies.'],
  ['notion', 'Notion and the Notion logo are trademarks of Notion Labs, Inc., and are used here with permission.'],
  ['slack', 'Slack is a trademark and service mark of Slack Technologies, Inc., registered in the U.S. and in other countries.'],
  ['vercel', 'Vercel, the Vercel design, Next.js and related marks, designs and logos are trademarks or registered trademarks of Vercel, Inc. or its affiliates in the US and other countries.'],
]);

/** Details display their provider notice inline; the catalog groups visible providers in its footer. */
export function PluginBrandAttributions({ ids, disclosure = false }: { ids: readonly string[]; disclosure?: boolean }) {
  const shown = new Set(ids);
  const notices = [...ATTRIBUTIONS].filter(([id]) => shown.has(id));
  if (!notices.length) return null;
  const credits = (
    <div className="space-y-1 text-xs leading-relaxed text-slate-600">
      {notices.map(([id, notice]) => <p key={id}>{notice}</p>)}
    </div>
  );
  return disclosure ? (
    <details className="text-sm text-slate-700">
      <summary className="w-fit cursor-pointer rounded py-3 font-medium underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700">
        Trademark notices
      </summary>
      {credits}
    </details>
  ) : credits;
}

export function PluginCategory({ category }: { category: PluginManifestView['category'] }) {
  const Icon = CATEGORY_ICONS[category];
  return (
    <span data-testid="plugin-category" className="inline-flex max-w-full items-center gap-1.5 text-xs text-slate-600">
      <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span>{CATEGORY_LABELS[category]}</span>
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
