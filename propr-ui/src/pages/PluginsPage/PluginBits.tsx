import { Activity, BookOpen, CircleCheck, CircleDashed, MessageSquare, Puzzle, Rocket, Ticket, Webhook } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PluginManifestView, PluginView } from '../../api/pluginsApi';
import { BADGES, CATEGORY_LABELS, pluginBadge } from './pluginUi';
import cloudflareMark from './marks/cloudflare.png';
import discordMark from './marks/discord.png';
import jiraMark from './marks/jira.png';
import linearMark from './marks/linear.png';
import notionBadge from './marks/notion-made-for.png';
import sentryMark from './marks/sentry.png';
import slackMark from './marks/slack.png';
import teamsMark from './marks/teams.png';
import vercelMark from './marks/vercel.png';

const PROVIDER_MARKS = new Map([
  ['cloudflare', cloudflareMark], ['discord', discordMark], ['jira', jiraMark], ['linear', linearMark],
  ['sentry', sentryMark], ['slack', slackMark], ['teams', teamsMark], ['vercel', vercelMark],
]);

const CATEGORY_ICONS = {
  messaging: MessageSquare, 'issue-tracking': Ticket, observability: Activity,
  deployment: Rocket, context: BookOpen, other: Puzzle,
} as const;

/** Render only ProPR-bundled provider images; never load manifest image markup or URLs. */
export function PluginMark({ id }: { id: string }) {
  // Notion uses its complete integration badge beneath the description, not a leading logo.
  if (id === 'notion') return null;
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

/** Show the official, complete Notion integration badge in a secondary spot. */
export function NotionIntegrationBadge() {
  return <img src={notionBadge} alt="Made for Notion" width={528} height={240} className="block h-auto w-[6.6rem] max-w-full" />;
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

/** A direct detail view and a filtered catalog each credit only the marks they show. */
export function PluginBrandAttributions({ ids }: { ids: readonly string[] }) {
  const shown = new Set(ids);
  const notices = [...ATTRIBUTIONS].filter(([id]) => shown.has(id));
  return notices.length > 0 && (
    <div className="space-y-1 text-xs leading-relaxed text-slate-600">
      {notices.map(([id, notice]) => <p key={id}>{notice}</p>)}
    </div>
  );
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

/** One step of the plugin detail: a numbered heading with its done / to do state. */
export function PluginStep({ number, title, done, children }: { number: number; title: string; done: boolean; children: ReactNode }) {
  const id = `plugin-step-${number}`;
  return (
    <section aria-labelledby={id} data-testid="plugin-step" data-done={done} className="ledger-panel p-4 sm:p-5">
      <h2 id={id} className="flex flex-wrap items-center gap-2 text-base font-semibold text-slate-900">
        {done ? <CircleCheck aria-hidden="true" className="h-5 w-5 text-teal-700" /> : <CircleDashed aria-hidden="true" className="h-5 w-5 text-slate-400" />}
        <span>{number}. {title}</span>
        <span className={`text-xs font-medium ${done ? 'text-teal-800' : 'text-slate-500'}`}>{done ? 'Done' : 'To do'}</span>
      </h2>
      <div className="mt-3 space-y-3 text-sm text-slate-700">{children}</div>
    </section>
  );
}

/** A manifest link: only `https` URLs reach this component. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="break-all font-medium text-teal-700 underline hover:text-teal-800">{children}</a>;
}
