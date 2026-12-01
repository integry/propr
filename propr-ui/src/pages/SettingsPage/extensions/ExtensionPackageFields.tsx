import { formatDateTime, formatRelativeTime } from '../../../utils/dateFormat';
import { useEffect, useId, useState } from 'react';
import { extensionPackageNameFor, type ExtensionLibraryPackageServer, type ExtensionPackageResolution, type ExtensionSecretAcknowledgement, type ExtensionSecretStatus } from '@propr/shared';
import { resolveExtensionPackage } from '../../../api/extensionProfilesApi';
import SecretInput from '../SecretInput';
import { buttonClass, fieldErrorClass, hintClass, inputClass, labelClass } from './extensionUi';
import { usePendingEntry } from './pendingEntries';
import type { ServerField } from './extensionValidation';
import { acknowledgementCovers, isExactVersion, packageRegistryLabel } from './packageServerUi';

type Patch = (patch: Partial<ExtensionLibraryPackageServer>) => void;


const lines = (text: string) => text.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.length > 0);
const envText = (env: ExtensionLibraryPackageServer['env']) => env.map(variable => `${variable.name}=${variable.value}`).join('\n');
const parseEnv = (text: string) => lines(text).map(line => {
  const index = line.indexOf('=');
  return index < 0 ? { name: line.trim(), value: '' } : { name: line.slice(0, index).trim(), value: line.slice(index + 1) };
});

/** "Check package": the registry's integrity value and the executable that will run. Nothing is installed or run. */
function PackageCheck({ server }: { server: ExtensionLibraryPackageServer }) {
  const identity = `${server.ecosystem}\n${server.package}\n${server.version}\n${server.bin ?? ''}`;
  const [checked, setChecked] = useState<{ identity: string; result?: ExtensionPackageResolution; error?: string; busy?: boolean }>();
  useEffect(() => { setChecked(value => (value && value.identity !== identity ? undefined : value)); }, [identity]);
  const check = () => {
    setChecked({ identity, busy: true });
    void resolveExtensionPackage({ ecosystem: server.ecosystem, package: server.package, version: server.version, ...(server.bin ? { bin: server.bin } : {}) })
      .then(response => setChecked(value => (value?.identity === identity ? { identity, result: response.package } : value)))
      .catch(error => setChecked(value => (value?.identity === identity ? { identity, error: (error as Error).message } : value)));
  };
  const shown = checked?.identity === identity ? checked : undefined;
  return (
    <div className="space-y-2 text-sm">
      <button type="button" className={buttonClass} disabled={!extensionPackageNameFor(server.ecosystem).safeParse(server.package).success || !isExactVersion(server.version, server.ecosystem) || shown?.busy} onClick={check}>
        {shown?.busy ? 'Checking…' : 'Check package'}
      </button>
      <p className={hintClass}>Looks up the version and executable on {packageRegistryLabel(server.ecosystem)}. Check reads metadata only.</p>
      {shown?.result && (
        <dl role="status" data-testid="extension-package-check" className="grid gap-x-3 gap-y-1 break-all rounded-md bg-teal-50 p-2 text-xs text-teal-900 sm:grid-cols-[auto_1fr]">
          <dt className="font-semibold">Version</dt><dd>{shown.result.package}@{shown.result.version}</dd>
          <dt className="font-semibold">Executable</dt><dd>{shown.result.bin}{shown.result.bins.length > 1 ? ` (of ${shown.result.bins.join(', ')})` : ''}</dd>
          <dt className="font-semibold">Integrity</dt><dd>{shown.result.integrity}</dd>
        </dl>
      )}
      {shown?.error && <p role="alert" className="rounded-md bg-red-50 p-2 text-xs text-red-800">{shown.error}</p>}
    </div>
  );
}

/** Secret variables: names are saved with the server, values are write-only. */
function SecretVariables({ server, status, dropped, values, onValues, onChange }: {
  server: ExtensionLibraryPackageServer; status?: ExtensionSecretStatus; dropped: boolean; values: Record<string, string>; onValues: (values: Record<string, string>) => void; onChange: Patch;
}) {
  const [adding, setAdding] = useState('');
  const id = useId();
  usePendingEntry(adding);
  const saved = new Set(status && 'configuredEnv' in status ? status.configuredEnv ?? [] : []);
  const configured = dropped ? new Set<string>() : saved;
  const add = () => {
    const name = adding.trim();
    if (!name || server.secretEnv.includes(name)) return;
    onChange({ secretEnv: [...server.secretEnv, name] }); setAdding('');
  };
  return (
    <fieldset className="space-y-2 text-sm">
      <legend className="font-medium">Secret variables</legend>
      {server.secretEnv.map(name => (
        <div key={name} className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1">
            <label className={labelClass} htmlFor={`${id}-${name}`}>
              {name} <span className="text-[12px] text-slate-500">({configured.has(name) ? 'saved' : 'not set'})</span>
            </label>
            <SecretInput id={`${id}-${name}`} label={name} className={inputClass} value={values[name] ?? ''}
              placeholder={configured.has(name) ? 'Leave blank to keep the saved value' : 'Enter the value'}
              onChange={value => onValues({ ...values, [name]: value })} />
            {dropped && saved.has(name) && !values[name] && (
              <span className="mt-1 block text-[12px] text-amber-800">Changing the server name or package clears the stored value. Enter it again.</span>
            )}
          </div>
          <button type="button" className={buttonClass} aria-label={`Remove secret variable ${name}`} onClick={() => {
            const rest = { ...values }; delete rest[name]; onValues(rest);
            onChange({ secretEnv: server.secretEnv.filter(item => item !== name) });
          }}>Remove</button>
        </div>
      ))}
      <div className="flex flex-wrap items-end gap-2">
        <label className={`${labelClass} min-w-0 flex-1`}>
          New secret variable name
          <input className={inputClass} value={adding} placeholder="API_TOKEN" onChange={event => setAdding(event.target.value.toUpperCase())}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(); } }} />
        </label>
        <button type="button" className={buttonClass} disabled={!adding.trim()} onClick={add}>Add secret variable</button>
      </div>
    </fieldset>
  );
}

/**
 * Package, exact version, executable, arguments and variables of a local
 * package server, the "Check" registry lookup, and the secret variables with
 * the container trust-boundary warning and its acknowledgement.
 */
export function PackageServerFields({ server, status, secretsDropped = false, acknowledgement, secretValues, onSecretValues, acknowledged, onAcknowledged, problems = {}, onBlur, onChange }: {
  server: ExtensionLibraryPackageServer;
  status?: ExtensionSecretStatus;
  /** The name or package changed from the saved server, so its stored secret values will not carry over. */
  secretsDropped?: boolean;
  /** The saved acknowledgement of this server, if any. */
  acknowledgement?: ExtensionSecretAcknowledgement;
  secretValues: Record<string, string>;
  onSecretValues: (values: Record<string, string>) => void;
  acknowledged: boolean;
  onAcknowledged: (acknowledged: boolean) => void;
  /** Problems of fields the user has left, shown under them. */
  problems?: { package?: string; version?: string };
  onBlur?: (field: ServerField) => void;
  onChange: Patch;
}) {
  const warningId = useId();
  const packageId = useId();
  const packageErrorId = useId();
  const versionId = useId();
  const versionHintId = useId();
  const [argsText, setArgsText] = useState(() => server.args.join('\n'));
  const [env, setEnv] = useState(() => envText(server.env));
  const versionProblem = problems.version ?? (server.version !== '' && !isExactVersion(server.version, server.ecosystem)
    ? 'Enter an exact version such as 1.2.3. Ranges and tags (latest, ^1.2) are not accepted.' : undefined);
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className={labelClass}>
          <span>Package registry</span>
          <p data-testid="extension-package-registry" className="mt-1 py-1.5 font-medium">{packageRegistryLabel(server.ecosystem)}</p>
          <span className={hintClass}>Public {packageRegistryLabel(server.ecosystem)} registry only.</span>
        </div>
        <div>
          <label htmlFor={packageId} className={labelClass}>Package</label>
          <input id={packageId} className={inputClass} value={server.package} placeholder={server.ecosystem === 'pypi' ? 'mcp-server-fetch' : '@scope/mcp-server'} autoCapitalize="none" spellCheck={false}
            aria-invalid={Boolean(problems.package)} aria-describedby={problems.package ? packageErrorId : undefined}
            onChange={event => onChange({ package: event.target.value.trim() })} onBlur={() => onBlur?.('package')} />
          {problems.package && <span id={packageErrorId} role="alert" className={fieldErrorClass}>{problems.package}</span>}
        </div>
        <div>
          <label htmlFor={versionId} className={labelClass}>Exact version</label>
          <input id={versionId} className={inputClass} value={server.version} placeholder="1.2.3" aria-invalid={Boolean(versionProblem)} spellCheck={false}
            aria-describedby={versionProblem ? versionHintId : undefined}
            onChange={event => onChange({ version: event.target.value.trim() })} onBlur={() => onBlur?.('version')} />
          {versionProblem && <span id={versionHintId} className={fieldErrorClass}>{versionProblem}</span>}
        </div>
        <label className={labelClass}>
          {server.ecosystem === 'pypi' ? 'Console script (optional)' : 'Executable (optional)'}
          <input className={inputClass} value={server.bin ?? ''} placeholder="Only when the package has several" spellCheck={false}
            onChange={event => onChange({ bin: event.target.value.trim() || undefined })} />
        </label>
      </div>
      <PackageCheck server={server} />
      {server.integrity && <p className="break-all text-[12px] text-slate-600">Pinned integrity: {server.integrity}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={labelClass}>
          Arguments
          <textarea className={`${inputClass} font-mono`} rows={3} value={argsText} spellCheck={false} placeholder={'--read-only\n--port=0'}
            onChange={event => { setArgsText(event.target.value); onChange({ args: lines(event.target.value) }); }} />
          <span className={hintClass}>One argument per line, passed as is. No shell.</span>
        </label>
        <label className={labelClass}>
          Variables
          <textarea className={`${inputClass} font-mono`} rows={3} value={env} spellCheck={false} placeholder="LOG_LEVEL=info"
            onChange={event => { setEnv(event.target.value); onChange({ env: parseEnv(event.target.value) }); }} />
          <span className={hintClass}>One NAME=value per line. Plain values, saved with the server and shown here.</span>
        </label>
      </div>
      <SecretVariables server={server} status={status} dropped={secretsDropped} values={secretValues} onValues={onSecretValues} onChange={onChange} />
      {server.secretEnv.length > 0 && (
        <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          <p id={warningId}>
            This server runs in the same container as the agent. The agent, its shell commands and the repository’s setup scripts can read
            these secret values; output redaction does not stop that. HTTPS servers keep their credential in ProPR instead. Use a narrowly
            scoped credential that is safe for the agent to hold.
          </p>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 h-4 w-4" checked={acknowledged} aria-describedby={warningId} onChange={event => onAcknowledged(event.target.checked)} />
            <span>I understand that these values are readable inside the task container.</span>
          </label>
          {acknowledgement && acknowledgementCovers(acknowledgement, server) && (
            <p className="text-xs">Acknowledged by user {acknowledgement.actor} <span title={formatDateTime(acknowledgement.at)}>{formatRelativeTime(acknowledgement.at)}</span>.</p>
          )}
        </div>
      )}
    </div>
  );
}
