import { useState, type ReactNode } from 'react';
import { Info, X } from 'lucide-react';
import {
  AGENT_EXECUTION_RUNTIME_LABELS, FLY_BETA_FEEDBACK, FLY_BETA_MESSAGE, FLY_SETUP_DOCS, RUNTIME_CAPABILITY_DOCS,
  isBetaAgentRuntime, type AgentExecutionCapabilities,
} from '@propr/shared';
import { dismissFlyBeta, useAgentExecutionCapabilities } from '../hooks/useAgentExecutionCapabilities';

export const runtimeLabel = (runtime: string) => AGENT_EXECUTION_RUNTIME_LABELS[runtime] ?? runtime;
export const runtimeNames = (runtimes: readonly string[]) => runtimes.map(runtimeLabel).join(', ');

export function RuntimeBetaBadge({ runtime }: { runtime: string }) {
  if (!isBetaAgentRuntime(runtime)) return null;
  return <span className="ml-1.5 inline-block rounded bg-sky-100 px-1.5 py-0.5 align-middle text-[10px] font-medium leading-none text-sky-800">Beta</span>;
}

const linkClass = 'font-medium underline underline-offset-2';
export function RuntimeCapabilityNote({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <p role="note" className={`my-1 text-xs leading-5 text-slate-600 ${className}`}>
    {children}{' '}<a href={RUNTIME_CAPABILITY_DOCS} target="_blank" rel="noreferrer" className={linkClass}>Runtime capabilities</a>
  </p>;
}

export function runtimeForAgent(data: AgentExecutionCapabilities | undefined, agentId: string | undefined) {
  const name = data?.agents.find(agent => agent.id === agentId)?.runtime;
  return data?.runtimes.find(runtime => runtime.runtime === name);
}

export function ActiveRuntimeNotes({ feature, className }: { feature: 'network' | 'repository-network' | 'runtime-packages' | 'mcp' | 'goals'; className?: string }) {
  const data = useAgentExecutionCapabilities();
  if (!data) return null;
  const active = data.runtimes.filter(runtime => data.activeRuntimes.includes(runtime.runtime));
  if (!active.length) return null;
  if (feature === 'goals') {
    return active.some(runtime => runtime.goals) ? null : <RuntimeCapabilityNote className={className}>Unavailable on {runtimeNames(data.activeRuntimes)}. Goals need Docker with a bind-mounted workspace.</RuntimeCapabilityNote>;
  }
  if (feature === 'runtime-packages') {
    const unsupported = active.filter(runtime => !runtime.runtimePackages).map(runtime => runtime.runtime);
    return unsupported.length ? <RuntimeCapabilityNote>{runtimeNames(unsupported)} cannot install instance runtime packages.</RuntimeCapabilityNote> : null;
  }
  if (feature === 'mcp') {
    const unavailable = active.filter(runtime => !runtime.mcpPrivateNetwork);
    if (!unavailable.length) return null;
    return <RuntimeCapabilityNote>{runtimeNames(unavailable.map(runtime => runtime.runtime))} cannot join the private Docker network for ProPR MCP. Configure a reachable MCP URL{unavailable.some(runtime => runtime.mcpReverseForward) && ' or use the SSH reverse forward on Sprites'}.</RuntimeCapabilityNote>;
  }
  const refused = active.filter(runtime => runtime.restrictedNetwork === 'refused').map(runtime => runtime.runtime);
  const dnsAllowlist = active.filter(runtime => runtime.restrictedNetwork === 'dns-allowlist').map(runtime => runtime.runtime);
  if (!refused.length && !dnsAllowlist.length) return null;
  return <RuntimeCapabilityNote>
    {feature === 'repository-network' && <>Set the repository’s network mode in <code>.propr/workflow.yml</code>.{' '}</>}
    {!!refused.length && <>{runtimeNames(refused)} refuses restricted-network runs.{' '}</>}
    {!!dnsAllowlist.length && <>{runtimeNames(dnsAllowlist)} enforces restricted networking through a DNS allowlist for supported agents.</>}
  </RuntimeCapabilityNote>;
}

export function FlyBetaNotice({ dashboard = false }: { dashboard?: boolean }) {
  const data = useAgentExecutionCapabilities();
  const [dismissed, setDismissed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  if (!data?.flyBeta || (dashboard && (dismissed || data.flyBetaDismissed))) return null;
  const dismiss = async () => {
    setSaving(true);
    setError(false);
    try { await dismissFlyBeta(); setDismissed(true); }
    catch { setError(true); }
    finally { setSaving(false); }
  };
  return <aside aria-label="Fly.io beta" className={`${dashboard ? 'mx-4 my-3 sm:mx-6' : 'my-3'} flex items-start gap-2 rounded-md border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950`}>
    <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-sky-700" />
    <div className="min-w-0 flex-1">
      <p>{FLY_BETA_MESSAGE}</p>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <a href={FLY_SETUP_DOCS} className={linkClass} target="_blank" rel="noreferrer">Fly setup</a>
        <a href={RUNTIME_CAPABILITY_DOCS} className={linkClass} target="_blank" rel="noreferrer">Runtime capabilities</a>
        <a href={FLY_BETA_FEEDBACK} className={linkClass} target="_blank" rel="noreferrer">Share feedback</a>
      </div>
      {error && <p role="alert" className="mt-1 text-xs">Could not save the dismissal. Try again.</p>}
    </div>
    {dashboard && <button type="button" aria-label="Dismiss Fly.io beta notice" disabled={saving}
      onClick={() => void dismiss()} className="-mr-1 -mt-1 rounded p-1.5 hover:bg-sky-100">
      <X size={16} aria-hidden="true" />
    </button>}
  </aside>;
}
