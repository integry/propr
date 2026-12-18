import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { CircleAlert, Clock3, Info } from 'lucide-react';

const noticeAppearance = {
  error: { Icon: CircleAlert, accent: 'text-rose-600' },
  attention: { Icon: Clock3, accent: 'text-amber-700' },
  progress: { Icon: Clock3, accent: 'text-sky-700' },
  neutral: { Icon: Info, accent: 'text-slate-500' },
};

export const AGENT_HEALTH_LANE = 'mt-2 min-w-0 border-l border-slate-200 pl-2.5';

export function AgentHealthAction({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className="inline-flex min-h-7 min-w-0 items-center gap-1.5 rounded border border-slate-300 bg-white px-2 py-0.5 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50 touch:min-h-11" {...props}>
      {children}
    </button>
  );
}

export function AgentHealthNotice({ tone, title, summary, actions, role = 'status' }: {
  tone: keyof typeof noticeAppearance;
  title: string;
  summary: ReactNode;
  actions?: ReactNode;
  role?: 'status' | 'alert';
}) {
  const { Icon, accent } = noticeAppearance[tone];
  return (
    <div data-testid="agent-health-notice" className={`${AGENT_HEALTH_LANE} flex flex-wrap items-start gap-x-3 gap-y-1.5`}>
      <div role={role} className="flex min-w-0 flex-[1_1_16rem] items-start gap-1.5 pt-1 text-xs leading-5 text-slate-600">
        <Icon className={`mt-[3px] h-3.5 w-3.5 shrink-0 ${accent}`} aria-hidden="true" />
        <div className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
          <p className="inline font-semibold text-slate-800">{title}</p>
          <p className="ml-1.5 inline">{summary}</p>
        </div>
      </div>
      {actions && <div className="flex min-w-0 flex-wrap items-center gap-1.5">{actions}</div>}
    </div>
  );
}
