import { useMemo, useState, type FormEvent } from 'react';
import { Plug } from 'lucide-react';
import type { PluginSettingValue } from '@propr/shared';
import { CreationDialog } from '../../../components/CreationDialog';
import { setProviderRunnerSettings, type RunnerProviderType, type RunnerStatus } from '../../../api/runnersApi';
import { clientSettingErrors, draftsOf } from '../../PluginsPage/pluginSettingsUi';
import { buttonClass, primaryButtonClass } from '../extensions/extensionUi';
import { ProviderRunnerFields, actionsClass, bodyClass } from './RunnerDialogs';
import { parseScaling, providerSettingsOf, typeKey, useProviderRunnerDrafts, type SettingsScalingKey } from './providerRunnerSettings';

const neutralSmall = 'rounded-sm border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';

const EDIT_SCALING_KEYS: readonly SettingsScalingKey[] = ['maxMachines', 'minWarm', 'runsPerMachine', 'idleSeconds', 'joinTimeoutSeconds'];

/**
 * Edit a provider runner's settings in place: the same fields as adding it,
 * filled with its current settings. The runner keeps its id, so agents that
 * list it need no change. Machines started with other provider settings
 * finish their runs and are then retired; new machines use the new settings.
 */
export function EditProviderRunnerDialog({ runner, providerTypes, repositories = [], onClose, onSaved }: {
  runner: RunnerStatus;
  providerTypes: RunnerProviderType[];
  repositories?: string[];
  onClose: () => void;
  onSaved: (runner: RunnerStatus | null) => void;
}) {
  const provider = runner.provider;
  const type = provider ? providerTypes.find(entry => entry.plugin === provider.plugin && entry.provider === provider.provider) : undefined;
  const saved = useMemo(() => (provider?.settings ?? {}) as Record<string, PluginSettingValue>, [provider]);
  const fields = useProviderRunnerDrafts(
    () => (type ? draftsOf(type.settings, saved) : {}),
    () => ({
      maxMachines: String(provider?.maxMachines ?? ''), minWarm: String(provider?.minWarm ?? ''), runsPerMachine: String(provider?.runsPerMachine ?? ''),
      idleSeconds: String(provider?.idleSeconds ?? ''), joinTimeoutSeconds: String(provider?.joinTimeoutSeconds ?? ''), limit: '',
    }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const liveMachines = runner.machines.filter(machine => machine.state !== 'destroyed' && machine.state !== 'destroying').length;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!type || busy) return;
    const problems = clientSettingErrors(type.settings, fields.drafts, true, saved);
    const { numbers, problems: numberProblems } = parseScaling(fields.scaling, EDIT_SCALING_KEYS);
    fields.setSettingErrors(problems);
    fields.setScalingErrors(numberProblems);
    if (Object.keys(problems).length || Object.keys(numberProblems).length) return;
    setBusy(true);
    setError(null);
    try {
      const result = await setProviderRunnerSettings(runner.id, {
        settings: providerSettingsOf(type, fields.drafts, saved),
        maxMachines: numbers.maxMachines!,
        ...(numbers.minWarm !== undefined ? { minWarm: numbers.minWarm } : {}),
        ...(numbers.runsPerMachine !== undefined ? { runsPerMachine: numbers.runsPerMachine } : {}),
        ...(numbers.idleSeconds !== undefined ? { idleSeconds: numbers.idleSeconds } : {}),
        ...(numbers.joinTimeoutSeconds !== undefined ? { joinTimeoutSeconds: numbers.joinTimeoutSeconds } : {}),
      });
      onSaved(result.runner);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CreationDialog title={`Edit settings of ${runner.id}`} icon={Plug} closeLabel="Close edit runner settings" onClose={onClose} busy={busy}
      description={provider ? `${provider.plugin}/${provider.provider}. The runner keeps its id, so agents that list it need no change.` : 'The runner keeps its id, so agents that list it need no change.'}>
      <form onSubmit={event => void submit(event)} noValidate aria-label={`Settings of ${runner.id}`}>
        <fieldset disabled={busy} className={bodyClass}>
          {!type ? (
            <p className="text-slate-600" data-testid="runner-settings-unavailable">
              {provider
                ? `No installed plugin provides ${provider.plugin}/${provider.provider} now. Install or enable the plugin to edit this runner's settings.`
                : 'Only a provider runner has settings to edit.'}
            </p>
          ) : (
            <>
              <p className="text-[12px] leading-5 text-slate-600" data-testid="runner-settings-effect">
                Machines running now keep their runs. {liveMachines > 0 ? 'If the provider settings change, the machines started with the current ones take no new runs and are retired once their runs end. ' : ''}New machines use the new settings.
              </p>
              <ProviderRunnerFields idPrefix="edit-provider-runner" type={type} scope={typeKey(type)} drafts={fields.drafts} settingErrors={fields.settingErrors}
                onSetting={fields.onSetting} scaling={fields.scaling} scalingKeys={EDIT_SCALING_KEYS} scalingErrors={fields.scalingErrors}
                onScaling={fields.onScaling} busy={busy} repositories={repositories} />
            </>
          )}
          {error && <p role="alert" className="text-[12px] text-red-700 [overflow-wrap:anywhere]">{error}</p>}
        </fieldset>
        <div data-creation-actions className={actionsClass}>
          <button type="button" className={`${buttonClass} mr-auto`} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={primaryButtonClass} disabled={busy || !type}>{busy ? 'Saving…' : 'Save settings'}</button>
        </div>
      </form>
    </CreationDialog>
  );
}

/** The Edit settings action of a provider runner's row, and its dialog while open. */
export function EditProviderSettingsAction({ runner, providerTypes, onChanged }: {
  runner: RunnerStatus;
  providerTypes: RunnerProviderType[];
  onChanged: (runner: RunnerStatus | null) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!runner.provider) return null;
  return (
    <>
      <button type="button" className={neutralSmall} aria-pressed={open}
        title="Change the provider settings and scaling limits in place; the runner keeps its id"
        onClick={() => setOpen(true)}>Edit settings</button>
      {open && <EditProviderRunnerDialog runner={runner} providerTypes={providerTypes} onClose={() => setOpen(false)} onSaved={onChanged} />}
    </>
  );
}
