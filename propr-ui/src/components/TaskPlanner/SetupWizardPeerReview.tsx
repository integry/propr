import type { Dispatch, SetStateAction } from 'react';
import type { PlannerConfig } from './setupWizardHooks';

const labelClass = 'flex min-w-0 max-w-full flex-wrap items-center justify-between gap-1 text-xs text-slate-500';
const selectClass = 'max-w-full rounded-md border border-slate-200 bg-white px-2 py-1 text-slate-700';

export function SetupWizardPeerReview({ config, setConfig, disabled }: {
  config: PlannerConfig; setConfig: Dispatch<SetStateAction<PlannerConfig>>; disabled: boolean;
}) {
  return <>
    <label className={labelClass}>Peer review
      <select className={selectClass} disabled={disabled} value={String(config.peerReview?.enabled ?? '')} onChange={event => {
        const enabled = event.target.value;
        setConfig(previous => ({ ...previous, peerReview: { ...previous.peerReview, enabled: enabled === '' ? undefined : enabled === 'true' } }));
      }}>
        <option value="">Instance default</option><option value="true">Enabled</option><option value="false">Disabled</option>
      </select>
    </label>
    {(['panelSize', 'maxCycles'] as const).map(key => <label key={key} className={labelClass}>{key === 'panelSize' ? 'Reviewers' : 'Review cycles'}
      <select className={selectClass} disabled={disabled} value={config.peerReview?.[key] ?? ''} onChange={event => {
        const value = Number(event.target.value) || undefined;
        setConfig(previous => ({ ...previous, peerReview: { ...previous.peerReview, [key]: value } }));
      }}><option value="">Instance default</option>{(key === 'panelSize' ? [1,2,3,4,5] : [1,2,3]).map(n => <option key={n}>{n}</option>)}</select>
    </label>)}
  </>;
}
