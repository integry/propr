import { useEffect, useState } from 'react';
import { Bot, Mail } from 'lucide-react';
import { getDotWakeEmail, type DotWakeEmailSettings } from '../../api/dotWakeEmailApi';
import { useCurrentUser, userHasPermission } from '../../contexts/AuthContext';
import { useDemoMode } from '../../contexts/DemoModeContext';
import { DotSingleWake } from './DotSingleWake';
import { DotWakeWorkerForm } from './DotWakeWorkerForm';
import { DotRepositoryRouting } from './DotRepositoryRouting';

const panel = 'min-w-0 rounded-md border border-slate-200 bg-slate-50';
const summary = 'cursor-pointer rounded-md p-3 text-sm font-medium text-slate-900';
const icon = 'mx-1 inline h-4 w-4 align-text-bottom';

function DotSettingsPanels() {
  const [connections, setConnections] = useState(false);
  const [email, setEmail] = useState(false);
  const [settings, setSettings] = useState<DotWakeEmailSettings>();
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);
  const open = connections || email;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setSettings(undefined); setLoadError(false);
    getDotWakeEmail(controller.signal).then(result => {
      if (!controller.signal.aborted) setSettings(result);
    }).catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [open, reload]);
  const loading = <div className="p-3 text-sm">{loadError ? <>
    <p role="alert">Couldn’t load Dot settings.</p>
    <button type="button" className="underline" onClick={() => setReload(value => value + 1)}>Try again</button>
  </> : <p role="status">Loading Dot settings…</p>}</div>;
  return <>
    <details className={panel} onToggle={e => { if (e.target === e.currentTarget) setConnections(e.currentTarget.open); }}>
      <summary className={summary}><Bot className={icon} aria-hidden="true" /> Connected Dots</summary>
      {connections && (settings ? <div className="space-y-3 border-t border-slate-200 p-3 text-sm text-slate-700">
        <p>To identify a connection, ask that Dot: <q>What is my ProPR connection name and code?</q>
          {' '}It can check with <code>get_dot_worker_instructions</code> without claiming work. Match the code below and give it a name.</p>
        <button type="button" className="text-xs font-medium text-primary-700 underline" onClick={() => setReload(value => value + 1)}>Reload connections</button>
        {!settings.workers?.length && <p>No Dots connected. Connect a Dot to the worker endpoint in Dot worker setup.</p>}
        {settings.workers?.map(worker => <DotWakeWorkerForm key={worker.connectionId + worker.generation} worker={worker}
          canEnable={!settings.enabled && settings.relayConfigured}
          onSaved={saved => setSettings(prev => prev && ({ ...prev, workers: prev.workers?.map(w =>
            w.connectionId === saved.connectionId && w.generation === saved.generation ? saved : w) }))} />)}
        {settings.repositories && settings.repoRouting && <DotRepositoryRouting settings={settings} onSaved={(repository, connections) =>
          setSettings(prev => prev && ({ ...prev, repoRouting: { ...prev.repoRouting, [repository]: connections } }))} />}
      </div> : loading)}
    </details>
    <details className={panel} onToggle={e => { if (e.target === e.currentTarget) setEmail(e.currentTarget.open); }}>
      <summary className={summary}><Mail className={icon} aria-hidden="true" /> Email wake-up <span className="ml-1 text-xs font-normal text-slate-600">Optional</span></summary>
      {email && (settings ? <DotSingleWake settings={settings} onSaved={draft =>
        setSettings(prev => prev && ({ ...prev, ...draft }))} /> : loading)}
    </details>
  </>;
}

export function DotWakeEmail() {
  const user = useCurrentUser();
  const { isDemoMode } = useDemoMode();
  return userHasPermission(user, 'instance.manage_agents') && !isDemoMode ? <DotSettingsPanels key={user?.id} /> : null;
}
