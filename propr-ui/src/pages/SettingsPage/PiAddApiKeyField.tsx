import { useId } from 'react';
import { PI_PROVIDERS } from '@propr/shared';
import SecretInput from './SecretInput';
import type { PiApiKeyDraft } from './agentCredentialSetupUtils';

const providers = PI_PROVIDERS.filter(provider => provider.apiKeyEnv);

export default function PiAddApiKeyField({ value, onChange }: {
  value?: PiApiKeyDraft;
  onChange: (draft: PiApiKeyDraft | undefined) => void;
}) {
  const id = useId();
  return <div className="space-y-2">
    <label className="block text-sm font-medium text-gray-700" htmlFor={id}>Pi API key provider</label>
    <select id={id} value={value?.name ?? ''} className="w-full rounded-md border border-gray-300 bg-gray-50 px-3 py-1.5 text-sm"
      onChange={event => onChange(event.target.value ? { name: event.target.value, value: '' } : undefined)}>
      <option value="">Select a provider</option>
      {providers.map(provider => <option key={provider.id} value={provider.apiKeyEnv}>{provider.label}</option>)}
    </select>
    {value && <>
      <label className="block text-sm font-medium text-gray-700" htmlFor={`${id}-key`}>Pi API key</label>
      <SecretInput key={value.name} id={`${id}-key`} label="Pi API key" placeholder="Enter your provider API key" value={value.value}
        onChange={key => onChange({ ...value, value: key })} className="rounded-md border border-gray-300 bg-gray-50 px-3 py-1.5 text-sm" />
    </>}
    <p className="text-xs text-slate-600">No login or existing config is needed. Choose Pi models after saving.</p>
  </div>;
}
