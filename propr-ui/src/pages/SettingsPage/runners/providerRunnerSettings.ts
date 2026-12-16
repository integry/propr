/** The fields of a provider runner's settings, shared by adding a runner and editing one, and their parsing. */
import { useState } from 'react';
import type { PluginSettingValue } from '@propr/shared';
import type { RunnerProviderType } from '../../../api/runnersApi';
import { settingsPayload, type SettingDraft, type SettingDrafts } from '../../PluginsPage/pluginSettingsUi';
import { parseWholeNumber } from './runnerFormat';

export const SCALING_FIELDS = [
  { key: 'maxMachines', label: 'Max machines', min: 1, optional: false, initial: '2', hint: 'Machines the provider may run at once.' },
  { key: 'minWarm', label: 'Min warm', min: 0, optional: true, initial: '', hint: 'Machines kept ready with no run waiting.' },
  { key: 'runsPerMachine', label: 'Runs per machine', min: 1, optional: true, initial: '', hint: 'Concurrent runs on one machine.' },
  { key: 'idleSeconds', label: 'Idle seconds', min: 0, optional: true, initial: '', hint: 'Idle time before a machine is destroyed.' },
  { key: 'joinTimeoutSeconds', label: 'Join timeout (seconds)', min: 1, optional: true, initial: '', hint: 'How long a new machine may take to join.' },
  { key: 'limit', label: 'Run limit (optional)', min: 1, optional: true, initial: '', hint: 'Operator limit on concurrent runs on this runner.' },
] as const;
export type ScalingKey = typeof SCALING_FIELDS[number]['key'];
export type ScalingDraft = Record<ScalingKey, string>;
/** The scaling settings an edit replaces: the run limit has its own form (Set limit). */
export type SettingsScalingKey = Exclude<ScalingKey, 'limit'>;

export const typeKey = (type: RunnerProviderType) => `${type.plugin}:${type.provider}`;

/** The provider settings as the route takes them: keys without the prefix, scalar values only. */
export function providerSettingsOf(type: RunnerProviderType, drafts: SettingDrafts, saved: Record<string, PluginSettingValue> = {}): Record<string, string | number | boolean> {
  const payload = settingsPayload(type.settings, drafts, saved);
  return Object.fromEntries(Object.entries(payload)
    .filter((entry): entry is [string, PluginSettingValue] => entry[1] !== null)
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))) as Record<string, string | number | boolean>;
}

/** The scaling drafts as numbers, or the problem with each field. */
export function parseScaling(scaling: ScalingDraft, keys: readonly ScalingKey[]): { numbers: Partial<Record<ScalingKey, number>>; problems: Partial<Record<ScalingKey, string>> } {
  const numbers: Partial<Record<ScalingKey, number>> = {};
  const problems: Partial<Record<ScalingKey, string>> = {};
  for (const field of SCALING_FIELDS.filter(entry => keys.includes(entry.key))) {
    const parsed = parseWholeNumber(scaling[field.key], field.label, field.min, field.optional);
    if (parsed.error) problems[field.key] = parsed.error;
    else if (parsed.value !== undefined) numbers[field.key] = parsed.value;
  }
  return { numbers, problems };
}


/** Field state of the provider settings and scaling drafts, with their errors. */
export function useProviderRunnerDrafts(initialDrafts: () => SettingDrafts, initialScaling: () => ScalingDraft) {
  const [drafts, setDrafts] = useState<SettingDrafts>(initialDrafts);
  const [settingErrors, setSettingErrors] = useState<Record<string, string>>({});
  const [scaling, setScaling] = useState<ScalingDraft>(initialScaling);
  const [scalingErrors, setScalingErrors] = useState<Partial<Record<ScalingKey, string>>>({});
  const onSetting = (key: string, draft: SettingDraft) => {
    setDrafts(values => ({ ...values, [key]: draft }));
    setSettingErrors(values => Object.fromEntries(Object.entries(values).filter(([other]) => other !== key)));
  };
  const onScaling = (key: ScalingKey, value: string) => {
    setScaling(current => ({ ...current, [key]: value }));
    setScalingErrors(current => ({ ...current, [key]: undefined }));
  };
  return { drafts, setDrafts, settingErrors, setSettingErrors, onSetting, scaling, scalingErrors, setScalingErrors, onScaling };
}

