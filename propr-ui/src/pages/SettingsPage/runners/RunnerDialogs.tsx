import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, Check, Copy, Plug, Server } from 'lucide-react';
import { CreationDialog } from '../../../components/CreationDialog';
import { RelativeTime } from '../../../components/ui/RelativeTime';
import {
  addProviderRunner, addRemoteRunner,
  type AddRemoteRunnerResponse, type RunnerProviderType, type RunnerStatus,
} from '../../../api/runnersApi';
import { PluginSettingField } from '../../PluginsPage/PluginSettingFields';
import { clientSettingErrors, draftsOf, type SettingDraft, type SettingDrafts } from '../../PluginsPage/pluginSettingsUi';
import { buttonClass, inputClass, labelClass, hintClass, fieldErrorClass, primaryButtonClass } from '../extensions/extensionUi';
import {
  SCALING_FIELDS, parseScaling, providerSettingsOf, typeKey, useProviderRunnerDrafts, type ScalingDraft, type ScalingKey,
} from './providerRunnerSettings';

const RUNNER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const actionsClass = 'flex flex-none flex-wrap justify-end gap-3 border-t border-slate-200 bg-slate-50 px-5 py-4 sm:px-7';
export const bodyClass = 'min-w-0 space-y-4 px-5 py-5 text-sm sm:px-7';

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: ReactNode; error?: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      {children}
      {hint && <span className={hintClass}>{hint}</span>}
      {error && <span className={fieldErrorClass} role="alert">{error}</span>}
    </div>
  );
}

/** A read-only command with a copy button. */
export function CopyableCommand({ id, label, value }: { id: string; label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, () => setCopied(false));
  };
  return (
    <div>
      <label htmlFor={id} className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</label>
      <div className="mt-1 flex items-start gap-2">
        <textarea id={id} readOnly value={value} spellCheck={false} rows={Math.min(4, Math.ceil(value.length / 70) || 1)}
          onFocus={event => event.currentTarget.select()}
          className="min-w-0 flex-1 resize-none rounded-sm border border-slate-300 bg-slate-50 px-2 py-1.5 font-mono text-xs text-slate-800 [overflow-wrap:anywhere]" />
        <button type="button" className={buttonClass} onClick={copy} aria-label={`Copy ${label.toLowerCase()}`}>
          {copied ? <Check aria-hidden="true" className="mr-1 inline h-4 w-4" /> : <Copy aria-hidden="true" className="mr-1 inline h-4 w-4" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

/** Where the operator gets a new token when this one is lost or expires before the machine joins. */
export const JOIN_TOKEN_RECOVERY = 'If it is lost or expires before the machine joins, open the runner in this list and choose New join token (or run propr runner token <id>).';

/**
 * The one-time join command and its SSH form, after adding a remote runner or
 * replacing a pending runner's token. Without join instructions (no instance
 * URL configured) the bare token is shown.
 */
export function RunnerJoinDialog({ join, token, title = 'Join the remote runner', onClose }: {
  join?: AddRemoteRunnerResponse['join'];
  /** The bare token, when the instance could not build the join command. */
  token?: { token: string; expiresAt: string };
  title?: string;
  onClose: () => void;
}) {
  const expiresAt = join?.expiresAt ?? token?.expiresAt;
  return (
    <CreationDialog title={title} icon={Server} closeLabel="Close join instructions" onClose={onClose}
      description="Run one of these commands on the machine that will run agents.">
      <div className={bodyClass} data-testid="runner-join-instructions">
        <p className="flex items-start gap-2 rounded-sm border border-amber-300 bg-amber-50 px-3 py-2 text-[12px] leading-5 text-amber-900" role="note">
          <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden="true" />
          <span>The enrolment token is shown only once. Copy the command now. {JOIN_TOKEN_RECOVERY}</span>
        </p>
        {join ? (
          <>
            <CopyableCommand id="runner-join-command" label="Join command" value={join.command} />
            <CopyableCommand id="runner-join-ssh-command" label="Over SSH" value={join.sshCommand} />
          </>
        ) : token && (
          <>
            <CopyableCommand id="runner-join-token" label="Enrolment token" value={token.token} />
            <p className="text-[12px] text-slate-600">
              Set API_PUBLIC_URL (or PROPR_RUNNER_INSTANCE_URL) for the full command; meanwhile run <span className="font-mono">propr runner join &lt;instance url&gt; --token &lt;token&gt;</span> on the machine.
            </p>
          </>
        )}
        {expiresAt && (
          <p className="text-[12px] text-slate-500">
            Token expires <RelativeTime value={expiresAt} titlePrefix="Expires" className="font-medium text-slate-700" />
            {join && <>{' '}· joins <span className="font-mono">{join.instanceUrl}</span></>}
          </p>
        )}
      </div>
      <div data-creation-actions className={actionsClass}>
        <button type="button" className={primaryButtonClass} onClick={onClose}>Done</button>
      </div>
    </CreationDialog>
  );
}

/** Name, optional id and labels of a new remote runner; on success the join instructions replace the form. */
export function AddRemoteRunnerDialog({ existingIds, onClose, onAdded }: {
  existingIds: string[];
  onClose: () => void;
  onAdded: (runner: RunnerStatus | null) => void;
}) {
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [labels, setLabels] = useState('');
  const [sshTarget, setSshTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joined, setJoined] = useState<AddRemoteRunnerResponse | null>(null);

  const trimmedId = id.trim().toLowerCase();
  const idError = trimmedId && !RUNNER_ID_PATTERN.test(trimmedId)
    ? 'Use lowercase letters, digits and hyphens (up to 64)'
    : trimmedId && existingIds.includes(trimmedId) ? 'A runner with this id exists' : undefined;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || idError || busy) return;
    setBusy(true);
    setError(null);
    try {
      const labelList = labels.split(',').map(label => label.trim()).filter(Boolean);
      const result = await addRemoteRunner({
        name: name.trim(),
        ...(trimmedId ? { id: trimmedId } : {}),
        ...(labelList.length ? { labels: labelList } : {}),
        ...(sshTarget.trim() ? { sshTarget: sshTarget.trim() } : {}),
      });
      setJoined(result);
      onAdded(result.runner);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  if (joined) return <RunnerJoinDialog join={joined.join} onClose={onClose} />;

  return (
    <CreationDialog title="Add remote runner" icon={Server} closeLabel="Close add remote runner" onClose={onClose} busy={busy}
      description="A machine you run that dials out to this instance with `propr runner join`.">
      <form onSubmit={event => void submit(event)} noValidate>
        <fieldset disabled={busy} className={bodyClass}>
          <Field id="remote-runner-name" label="Name" hint="Shown in lists, e.g. the machine's hostname.">
            <input id="remote-runner-name" className={inputClass} value={name} onChange={event => setName(event.target.value)} required autoComplete="off" />
          </Field>
          <Field id="remote-runner-id" label="Runner id (optional)" error={idError}
            hint="The id agents list in their runtime. Derived from the name when empty.">
            <input id="remote-runner-id" className={`${inputClass} font-mono`} value={id} onChange={event => setId(event.target.value)} autoComplete="off" spellCheck={false} />
          </Field>
          <Field id="remote-runner-labels" label="Labels (optional)" hint="Comma-separated, e.g. gpu, macos.">
            <input id="remote-runner-labels" className={inputClass} value={labels} onChange={event => setLabels(event.target.value)} autoComplete="off" />
          </Field>
          <Field id="remote-runner-ssh" label="SSH target (optional)" hint="user@host, filled into the SSH form of the join command.">
            <input id="remote-runner-ssh" className={`${inputClass} font-mono`} value={sshTarget} onChange={event => setSshTarget(event.target.value)} autoComplete="off" spellCheck={false} />
          </Field>
          {error && <p role="alert" className="text-[12px] text-red-700 [overflow-wrap:anywhere]">{error}</p>}
        </fieldset>
        <div data-creation-actions className={actionsClass}>
          <button type="button" className={`${buttonClass} mr-auto`} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={primaryButtonClass} disabled={busy || !name.trim() || Boolean(idError)}>
            {busy ? 'Adding…' : 'Add runner'}
          </button>
        </div>
      </form>
    </CreationDialog>
  );
}

/**
 * A provider runner's settings fields: the provider settings generated from
 * the type's manifest schema (the same fields the Plugins page renders, with
 * `optionsFrom` choices loaded from the plugin) and its scaling limits. Shared
 * by adding a runner and editing one.
 */
export function ProviderRunnerFields({ idPrefix, type, scope, drafts, settingErrors, onSetting, scaling, scalingKeys, scalingErrors, onScaling, busy, repositories }: {
  idPrefix: string;
  type: RunnerProviderType;
  /** Re-mounts the setting fields when the provider type changes. */
  scope: string;
  drafts: SettingDrafts;
  settingErrors: Record<string, string>;
  onSetting: (key: string, draft: SettingDraft) => void;
  scaling: ScalingDraft;
  scalingKeys: readonly ScalingKey[];
  scalingErrors: Partial<Record<ScalingKey, string>>;
  onScaling: (key: ScalingKey, value: string) => void;
  busy: boolean;
  repositories: string[];
}) {
  const settingKeys = Object.keys(type.settings.properties);
  return (
    <>
      {settingKeys.length > 0 && (
        <div className="space-y-4 border-t border-slate-100 pt-4" data-testid={`${idPrefix}-settings`}>
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Provider settings</p>
          {settingKeys.map(key => (
            <div key={`${scope}-${key}`} data-setting={key}>
              <PluginSettingField name={key} setting={type.settings.properties[key]} draft={drafts[key]}
                required={type.settings.required.includes(key)} error={settingErrors[key]} disabled={busy}
                repositories={repositories} pluginId={type.plugin} onChange={draft => onSetting(key, draft)} />
            </div>
          ))}
        </div>
      )}
      <div className="grid gap-4 border-t border-slate-100 pt-4 sm:grid-cols-2" data-testid={`${idPrefix}-scaling`}>
        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 sm:col-span-2">Scaling</p>
        {SCALING_FIELDS.filter(field => scalingKeys.includes(field.key)).map(field => (
          <Field key={field.key} id={`${idPrefix}-${field.key}`} label={field.label} hint={field.hint} error={scalingErrors[field.key]}>
            <input id={`${idPrefix}-${field.key}`} className={`${inputClass} font-mono`} inputMode="numeric"
              value={scaling[field.key]} onChange={event => onScaling(field.key, event.target.value)} />
          </Field>
        ))}
      </div>
    </>
  );
}

/**
 * A runner backed by a plugin's runner provider: its type, the provider
 * settings generated from the type's manifest schema (the same fields the
 * Plugins page renders), and its scaling limits.
 */
export function AddProviderRunnerDialog({ providerTypes, existingIds, repositories = [], onClose, onAdded }: {
  providerTypes: RunnerProviderType[];
  existingIds: string[];
  repositories?: string[];
  onClose: () => void;
  onAdded: (runner: RunnerStatus | null) => void;
}) {
  const [selected, setSelected] = useState(() => (providerTypes[0] ? typeKey(providerTypes[0]) : ''));
  const type = providerTypes.find(entry => typeKey(entry) === selected);
  const [id, setId] = useState('');
  const fields = useProviderRunnerDrafts(
    () => (providerTypes[0] ? draftsOf(providerTypes[0].settings, {}) : {}),
    () => Object.fromEntries(SCALING_FIELDS.map(field => [field.key, field.initial])) as ScalingDraft,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scalingKeys = useMemo(() => SCALING_FIELDS.map(field => field.key), []);

  const trimmedId = id.trim().toLowerCase();
  const idError = trimmedId && !RUNNER_ID_PATTERN.test(trimmedId)
    ? 'Use lowercase letters, digits and hyphens (up to 64)'
    : trimmedId && existingIds.includes(trimmedId) ? 'A runner with this id exists' : undefined;

  const chooseType = (key: string) => {
    setSelected(key);
    const next = providerTypes.find(entry => typeKey(entry) === key);
    fields.setDrafts(next ? draftsOf(next.settings, {}) : {});
    fields.setSettingErrors({});
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!type || busy) return;
    if (!trimmedId || idError) { setError(idError ?? 'Runner id is required'); return; }
    const problems = clientSettingErrors(type.settings, fields.drafts, true);
    const { numbers, problems: numberProblems } = parseScaling(fields.scaling, scalingKeys);
    fields.setSettingErrors(problems);
    fields.setScalingErrors(numberProblems);
    if (Object.keys(problems).length || Object.keys(numberProblems).length) return;
    const settings = providerSettingsOf(type, fields.drafts);
    setBusy(true);
    setError(null);
    try {
      const result = await addProviderRunner({
        id: trimmedId, plugin: type.plugin, provider: type.provider, settings,
        maxMachines: numbers.maxMachines!,
        ...(numbers.minWarm !== undefined ? { minWarm: numbers.minWarm } : {}),
        ...(numbers.runsPerMachine !== undefined ? { runsPerMachine: numbers.runsPerMachine } : {}),
        ...(numbers.idleSeconds !== undefined ? { idleSeconds: numbers.idleSeconds } : {}),
        ...(numbers.joinTimeoutSeconds !== undefined ? { joinTimeoutSeconds: numbers.joinTimeoutSeconds } : {}),
        ...(numbers.limit !== undefined ? { limit: numbers.limit } : {}),
      });
      onAdded(result.runner);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CreationDialog title="Add provider runner" icon={Plug} closeLabel="Close add provider runner" onClose={onClose} busy={busy}
      description="Machines a plugin's runner provider creates on demand and destroys when idle.">
      <form onSubmit={event => void submit(event)} noValidate>
        <fieldset disabled={busy} className={bodyClass}>
          {providerTypes.length === 0 ? (
            <p className="text-slate-600" data-testid="runner-provider-none">
              No installed plugin offers a runner provider. Install and enable one on the Plugins page first.
            </p>
          ) : (
            <>
              <Field id="provider-runner-type" label="Provider" hint={type?.description}>
                <select id="provider-runner-type" className={inputClass} value={selected} onChange={event => chooseType(event.target.value)}>
                  {providerTypes.map(entry => (
                    <option key={typeKey(entry)} value={typeKey(entry)}>{entry.name} ({entry.pluginName}) · {entry.mode}{entry.priced ? '' : ' · unpriced'}</option>
                  ))}
                </select>
              </Field>
              <Field id="provider-runner-id" label="Runner id" error={idError}
                hint="The id agents list in their runtime, e.g. gpu-pool.">
                <input id="provider-runner-id" className={`${inputClass} font-mono`} value={id} onChange={event => setId(event.target.value)} autoComplete="off" spellCheck={false} />
              </Field>
              {type && (
                <ProviderRunnerFields idPrefix="provider-runner" type={type} scope={selected} drafts={fields.drafts} settingErrors={fields.settingErrors}
                  onSetting={fields.onSetting} scaling={fields.scaling} scalingKeys={scalingKeys} scalingErrors={fields.scalingErrors}
                  onScaling={fields.onScaling} busy={busy} repositories={repositories} />
              )}
            </>
          )}
          {error && <p role="alert" className="text-[12px] text-red-700 [overflow-wrap:anywhere]">{error}</p>}
        </fieldset>
        <div data-creation-actions className={actionsClass}>
          <button type="button" className={`${buttonClass} mr-auto`} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={primaryButtonClass} disabled={busy || !type}>{busy ? 'Adding…' : 'Add runner'}</button>
        </div>
      </form>
    </CreationDialog>
  );
}
