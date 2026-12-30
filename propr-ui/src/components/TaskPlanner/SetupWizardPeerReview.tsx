import type { Dispatch, SetStateAction } from 'react';
import type { PlannerConfig } from './setupWizardHooks';

export function SetupWizardPeerReview({ config, setConfig, disabled }: {
  config: PlannerConfig; setConfig: Dispatch<SetStateAction<PlannerConfig>>; disabled: boolean;
}) {
  return <>
    <label>Peer review
      <select disabled={disabled} value={String(config.peerReview?.enabled ?? '')} onChange={event => {
        const enabled = event.target.value;
        setConfig(previous => ({ ...previous, peerReview: { ...previous.peerReview, enabled: enabled === '' ? undefined : enabled === 'true' } }));
      }}>
        <option value="">Instance default</option><option value="true">Enabled</option><option value="false">Disabled</option>
      </select>
    </label>
    {(['panelSize', 'maxCycles'] as const).map(key => <label key={key}>{key === 'panelSize' ? 'Reviewers' : 'Review cycles'}
      <select disabled={disabled} value={config.peerReview?.[key] ?? ''} onChange={event => {
        const value = Number(event.target.value) || undefined;
        setConfig(previous => ({ ...previous, peerReview: { ...previous.peerReview, [key]: value } }));
      }}><option value="">Instance default</option>{(key === 'panelSize' ? [1,2,3,4,5] : [1,2,3]).map(n => <option key={n}>{n}</option>)}</select>
    </label>)}
  </>;
}
