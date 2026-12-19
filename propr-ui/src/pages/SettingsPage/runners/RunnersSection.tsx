import { useState } from 'react';
import { Plug, Plus, Server } from 'lucide-react';
import { ListSkeleton } from '../../../components/ui/Skeleton';
import { RelativeTime } from '../../../components/ui/RelativeTime';
import { formatCount } from '../../../utils/dateFormat';
import { useCurrentUser } from '../../../contexts/AuthContext';
import type { RunnerStatus } from '../../../api/runnersApi';
import { SettingsSection, SettingsStatus } from '../SettingsLayout';
import { canManageRunners } from '../settingsPermissions';
import { buttonClass, primaryButtonClass } from '../extensions/extensionUi';
import { AddProviderRunnerDialog, AddRemoteRunnerDialog } from './RunnerDialogs';
import { RunnerRow } from './RunnerRow';
import { useRunnersStatus } from './useRunnersStatus';

function summary(runners: RunnerStatus[]): { tone: 'ok' | 'warn' | 'error'; label: string } {
  const attention = runners.filter(runner => runner.health === 'disconnected' || runner.health === 'at_limit').length;
  const running = runners.reduce((total, runner) => total + runner.running, 0);
  const label = `${formatCount(runners.length)} runner${runners.length === 1 ? '' : 's'} · ${formatCount(running)} running`;
  return attention ? { tone: 'warn', label: `${label} · ${formatCount(attention)} need attention` } : { tone: 'ok', label };
}

/**
 * Settings > Runners: every runner agents can run on (built-in, remote,
 * provider-backed) with its connection, limits, counts, rate and load, kept
 * live over the socket. Administrators who manage instance settings only.
 */
export default function RunnersSection() {
  const user = useCurrentUser();
  if (!canManageRunners(user)) return null;
  return <RunnersControls />;
}

export function RunnersControls() {
  const { data, error, liveForbidden, replaceRunner } = useRunnersStatus();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'remote' | 'provider' | null>(null);
  const runners = data?.runners ?? [];
  const state = data ? summary(runners) : error ? { tone: 'error' as const, label: 'Unavailable' } : null;
  const existingIds = runners.map(runner => runner.id);

  return (
    <SettingsSection
      title="Runners"
      description="Where agent runs execute: this host's built-in runtime, remote machines that joined with propr runner join, and machines a plugin's runner provider creates. Agents list runners in order of preference."
      status={state && <SettingsStatus tone={state.tone} role="status">{state.label}</SettingsStatus>}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button type="button" className={primaryButtonClass} onClick={() => setDialog('remote')}>
          <Server className="mr-1 inline h-4 w-4" aria-hidden="true" />Add remote runner
        </button>
        <button type="button" className={buttonClass} onClick={() => setDialog('provider')} disabled={!data}>
          <Plug className="mr-1 inline h-4 w-4" aria-hidden="true" />Add provider runner
        </button>
        {data && (
          <span className="ml-auto text-[11px] text-slate-500">
            {liveForbidden ? 'Live updates unavailable · ' : ''}As of <RelativeTime value={data.asOf} />
          </span>
        )}
      </div>

      {!data && error && <p role="alert" className="text-[12px] text-red-700" data-testid="runners-error">Could not load runners: {error}</p>}
      {!data && !error && <ListSkeleton label="Loading runners…" layout="row" rows={3} />}
      {data && error && <p role="status" className="mb-2 text-[12px] text-amber-700">The last refresh failed ({error}); showing the previous read.</p>}

      {data && runners.length === 0 && (
        <div className="flex flex-col items-center gap-2 border-y border-slate-200 py-8 text-center" data-testid="runners-empty">
          <Server className="h-8 w-8 text-slate-300" aria-hidden="true" />
          <p className="text-sm font-medium text-slate-900">No runners yet</p>
          <button type="button" className={primaryButtonClass} onClick={() => setDialog('remote')}><Plus className="mr-1 inline h-4 w-4" aria-hidden="true" />Add remote runner</button>
        </div>
      )}

      {runners.length > 0 && (
        <ul className="divide-y divide-slate-200 border-y border-slate-200" aria-label="Runners" data-testid="runners-list">
          {runners.map(runner => (
            <RunnerRow key={runner.id} runner={runner} providerTypes={data?.providerTypes ?? []} expanded={expanded === runner.id}
              onToggle={() => setExpanded(current => (current === runner.id ? null : runner.id))}
              onChanged={replaceRunner} />
          ))}
        </ul>
      )}

      {dialog === 'remote' && (
        <AddRemoteRunnerDialog existingIds={existingIds} onClose={() => setDialog(null)} onAdded={replaceRunner} />
      )}
      {dialog === 'provider' && data && (
        <AddProviderRunnerDialog providerTypes={data.providerTypes} existingIds={existingIds} onClose={() => setDialog(null)} onAdded={replaceRunner} />
      )}
    </SettingsSection>
  );
}
