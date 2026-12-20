import { useState } from 'react';
import { PLUGIN_DESTINATION_LIMITS, validPluginDestinationLimit, type PluginDestinationLimitKey } from '@propr/shared';
import { updateSettings } from '../../api/configApi';
import { SettingsSection } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';

const labels = {
  plugin_outbound_endpoint_limit: 'Outbound webhook endpoints',
  plugin_chat_destination_limit: 'Named webhook destinations per chat plugin',
};
type Props = { saved: Partial<Record<PluginDestinationLimitKey, number>>; onSaved: (key: PluginDestinationLimitKey, value: number) => void };

function LimitField({ field, saved, onSaved }: Props & { field: PluginDestinationLimitKey }) {
  const policy = PLUGIN_DESTINATION_LIMITS[field];
  const initial = saved[field] ?? policy.default;
  const [draft, setDraft] = useState(String(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const value = Number(draft);
  const valid = /^\d+$/.test(draft) && validPluginDestinationLimit(field, value);
  const save = async () => {
    if (!valid || busy || value === initial) return;
    setBusy(true); setError('');
    try {
      await updateSettings({ [field]: value });
      onSaved(field, value);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save this limit.'); }
    finally { setBusy(false); }
  };
  return <div className="space-y-1">
    <label htmlFor={field} className="block font-medium">{labels[field]}</label>
    <div className="flex items-center gap-2"><input id={field} className={SETTINGS_CONTROL + ' max-w-24'} type="number" min={1} max={policy.max} step={1}
      value={draft} disabled={busy} onChange={event => { setDraft(event.target.value); setError(''); }} aria-describedby={field + '-help'} />
      <button type="button" className="rounded border px-3 py-1 disabled:opacity-50" onClick={() => void save()} disabled={busy || !valid || value === initial}>
        {busy ? 'Saving…' : 'Save limit'}</button></div>
    <p id={field + '-help'} className="text-xs text-slate-600">1–{policy.max}; default {policy.default}.</p>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function PluginDestinationLimitsSection(props: Props) {
  return <SettingsSection title="Plugin destination limits" description="Limit new destinations. Lowering a limit keeps existing URLs, credentials and deliveries. The chat limit applies separately to Slack, Discord and Teams, excluding their default and legacy URLs.">
    {(Object.keys(labels) as PluginDestinationLimitKey[]).map(field => <LimitField key={field + ':' + props.saved[field]} field={field} {...props} />)}
  </SettingsSection>;
}
