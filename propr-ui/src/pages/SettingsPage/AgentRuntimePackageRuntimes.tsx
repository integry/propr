import { RuntimeBetaBadge } from '../../components/AgentExecutionRuntime';
import { SettingsStatus, type SettingsStatusTone } from './SettingsLayout';
import type { AgentRuntimePackageRuntimeState } from '../../api/agentRuntimeApi';

function tone(status: AgentRuntimePackageRuntimeState['status']): SettingsStatusTone {
  if (status === 'ready') return 'ok';
  if (status === 'failed') return 'error';
  if (status === 'pending' || status === 'building') return 'warn';
  return 'pending';
}

/**
 * Each runner in use applies its own list: Docker the last built image; Sprites, Fly Machines and each
 * remote runner the list it accepted after its own package index check (a remote runner builds a derived
 * image from it). They can differ, e.g. while a change is pending or after one runner refused it, so each
 * row shows that runner's state and active list, and marks a remote runner that runs the image emulated.
 */
export function AgentRuntimePackageRuntimes({ runtimes }: { runtimes?: AgentRuntimePackageRuntimeState[] }) {
  if (!runtimes?.some(runtime => runtime.runtime !== 'docker')) return null;
  return (
    <ul aria-label="Runtime package state per runtime" className="mt-3 divide-y divide-slate-100 rounded border border-slate-200">
      {runtimes.map(runtime => (
        <li key={runtime.runtime} className="px-3 py-2">
          <div className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <span className="text-xs font-medium text-slate-800">{runtime.label}<RuntimeBetaBadge runtime={runtime.runtime} /></span>
              {runtime.emulated && (
                <span
                  className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-800 ring-1 ring-inset ring-amber-200"
                  title="This runner runs the amd64 agent image under emulation, so its runs are slower than on an amd64 host."
                >
                  emulated
                </span>
              )}
              <span className="ml-2 text-[11px] text-slate-500">{runtime.source}</span>
            </span>
            <SettingsStatus tone={tone(runtime.status)}>
              {runtime.status}{runtime.activePackages.length > 0 && ` · ${runtime.activePackages.length} active`}
            </SettingsStatus>
          </div>
          {runtime.activePackages.length > 0 && (
            <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500" title={runtime.activePackages.join(' ')}>
              {runtime.activePackages.join(' ')}
            </p>
          )}
          {runtime.error && <p className="mt-1 break-words text-[11px] leading-4 text-red-600">{runtime.error}</p>}
          {runtime.warning && !runtime.error && <p className="mt-1 break-words text-[11px] leading-4 text-amber-700">{runtime.warning}</p>}
        </li>
      ))}
    </ul>
  );
}
