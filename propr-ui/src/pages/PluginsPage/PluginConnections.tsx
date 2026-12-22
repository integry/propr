import { ChatWebhookDestinations, type ChatWebhookActions } from './ChatWebhookDestinations';
import { chatWebhookConnections, chatWebhookMode } from './pluginChatWebhookUi';
import { useState } from 'react';
import { pluginTokenProblem, type PluginSecretUrl, type PluginTokenAuthorization } from '@propr/shared';
import type { PluginConnectionView, PluginView } from '../../api/pluginsApi';
import { ExtensionOAuthConnection } from '../SettingsPage/extensions/ExtensionOAuthConnection';
import { ExternalLink, PluginStep, type PluginStepDisplay } from './PluginBits';
import { PluginWebhookUrls } from './PluginWebhookUrls';
import { PluginOAuthProgress } from './PluginOAuthProgress';
import type { PluginOAuthAttempt } from './pluginOAuthUi';
import { dangerButtonClass, formatWhen, inputClass, neededConnections, primaryButtonClass, safeHttpsUrl } from './pluginUi';

export interface PluginConnectionActions {
  /** Null when the instance has no public base URL: OAuth Connect is unavailable. */
  redirectUri: string | null;
  busy: boolean;
  oauthBusy: (name: string) => boolean;
  signIn?: PluginOAuthAttempt | null;
  onRefreshSignIn?: () => void;
  onConnect: (name: string) => void;
  onDisconnect: (name: string) => void;
  /** Store (`value`) or clear (`null`) a write-only secret; resolves true once saved. */
  onSetSecret: (name: string, value: string | null) => Promise<boolean>;
  /** Why the latest save or clear of connection `name` was refused (a token the service rejected), if it was. */
  secretError?: (name: string) => string | undefined;
}

const TYPE_LABELS = { oauth: 'OAuth sign-in', token: 'API token', signing_secret: 'Signing secret' } as const;

/** A connection as the manifest declares it, as far as checking its value goes. */
type DeclaredConnection = { type: string; label: string; authorization?: PluginTokenAuthorization; secretUrl?: PluginSecretUrl; [key: string]: unknown };

/** The token prefixes the manifest declares, if any. */
const declaredPrefixes = (declared?: DeclaredConnection): string[] | undefined => {
  const prefixes = declared?.prefixes;
  return Array.isArray(prefixes) ? prefixes.filter((prefix): prefix is string => typeof prefix === 'string') : undefined;
};

/** Why the entered value would be refused (the server checks the same), or null. */
function secretProblem(declared: DeclaredConnection | undefined, label: string, value: string): string | null {
  if (declared?.type === 'token') return pluginTokenProblem({ label, authorization: declared.authorization, secretUrl: declared.secretUrl, prefixes: declaredPrefixes(declared) }, value);
  if (/[\r\n\t]/.test(value)) return `The ${label} must be on one line: remove the line breaks`;
  return value.includes(' ') ? `The ${label} must not contain spaces` : null;
}

/** Whether a secret is stored, by whom and when. */
function storedNote(connection: PluginConnectionView): string {
  if (connection.state !== 'connected') return 'Not set.';
  const by = connection.setBy ? ` by administrator ${connection.setBy}` : '';
  const at = connection.setAt !== undefined ? ` · ${formatWhen(connection.setAt)}` : '';
  return `Stored${by}${at}. ProPR never shows it again.`;
}

/** Whether the manifest verifies this token with the service when it is saved. */
const checksToken = (declared?: DeclaredConnection): boolean => declared?.type === 'token' && typeof declared.check === 'string' && declared.check.length > 0;

/** The connection check: in progress while the save waits for it, then what it said when the stored token was saved. */
function CheckNote({ connection, checking, fieldId }: { connection: PluginConnectionView; checking: boolean; fieldId: string }) {
  if (checking) return <p id={`${fieldId}-check`} role="status" className="text-xs text-slate-600">Checking…</p>;
  const check = connection.state === 'connected' ? connection.check : undefined;
  if (!check) return null;
  if (check.status === 'verified') {
    return (
      <p id={`${fieldId}-check`} role="status" data-check="verified" className="text-xs text-teal-800 [overflow-wrap:anywhere]">
        <span className="font-medium">Verified</span> · {formatWhen(check.at)}{check.reason ? `. ${check.reason}` : ''}
      </p>
    );
  }
  return (
    <p id={`${fieldId}-check`} role="status" data-check="unverified" className="text-xs text-amber-800 [overflow-wrap:anywhere]">
      <span className="font-medium">Saved, not verified:</span> {check.reason ?? 'the service could not be reached'}
    </p>
  );
}

/** A stored token the service refused after it was saved (when a runner's machine was started or destroyed). */
function RefusedNote({ connection, fieldId }: { connection: PluginConnectionView; fieldId: string }) {
  const refused = connection.state === 'connected' ? connection.refused : undefined;
  if (!refused) return null;
  return (
    <p id={`${fieldId}-provider-refused`} role="alert" data-refused="provider" className="text-xs text-red-700 [overflow-wrap:anywhere]">
      <span className="font-medium">Refused after it was saved</span> · {formatWhen(refused.at)}, runner {refused.runner}: {refused.reason}.
      {' '}Runs and logins on its runners fail until you replace it above.
    </p>
  );
}

/** What the empty field shows: the shape of a URL, or the token's first declared prefix. */
function secretPlaceholder(declared: DeclaredConnection | undefined, webhookHosts?: string[]): string | undefined {
  if (webhookHosts) return 'https://…';
  const prefix = declaredPrefixes(declared)?.[0];
  return prefix ? `${prefix}…` : undefined;
}

function secretDescribedBy(fieldId: string, webhookHosts: string[] | undefined, problem: string | null) {
  const ids = [];
  if (webhookHosts) ids.push(`${fieldId}-hosts`);
  if (problem) ids.push(`${fieldId}-problem`);
  return ids.join(' ') || undefined;
}

/** A write-only secret: the field never shows a stored value, only whether one is set and by whom. */
function SecretField({ connection, declared, actions, locked, webhookHosts }: { connection: PluginConnectionView; declared?: DeclaredConnection; actions: PluginConnectionActions; locked: boolean; webhookHosts?: string[] }) {
  const [value, setValue] = useState('');
  const set = connection.state === 'connected';
  const fieldId = `plugin-secret-${connection.name}`;
  // Pasted tokens often carry a trailing line break; anything else wrong is shown before saving.
  const entered = value.trim();
  const problem = entered ? secretProblem(declared, connection.label, entered) : null;
  // A token the plugin verifies: the save waits for the service, so say so while it does.
  const [checking, setChecking] = useState(false);
  const refusal = actions.secretError?.(connection.name);
  const save = () => {
    setChecking(checksToken(declared));
    void actions.onSetSecret(connection.name, entered).then(ok => { if (ok) setValue(''); }).finally(() => setChecking(false));
  };
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-600">
        {storedNote(connection)}
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <label htmlFor={fieldId} className="min-w-0 flex-1 text-sm font-medium">{set ? `Replace ${connection.label}` : connection.label}
          {/* A long token (a Fly deploy token is ~700 characters) must be visible whole to be checked: not a one-line password field. */}
          <textarea id={fieldId} rows={3} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true"
            className={`${inputClass} resize-y font-mono text-xs [overflow-wrap:anywhere]`} value={value}
            aria-invalid={problem ? true : undefined}
            aria-describedby={secretDescribedBy(fieldId, webhookHosts, problem)}
            placeholder={secretPlaceholder(declared, webhookHosts)}
            onChange={event => setValue(event.target.value)} />
        </label>
        <button type="button" className={primaryButtonClass} disabled={actions.busy || !entered || Boolean(problem)} onClick={save}>{set ? 'Replace' : 'Save'}</button>
        {set && (
          <button type="button" className={dangerButtonClass} disabled={actions.busy || locked} onClick={() => void actions.onSetSecret(connection.name, null)}>Clear</button>
        )}
      </div>
      {problem && <p id={`${fieldId}-problem`} role="alert" className="text-xs text-red-700">{problem}</p>}
      {!problem && refusal && !checking && <p id={`${fieldId}-refused`} role="alert" className="text-xs text-red-700 [overflow-wrap:anywhere]">{refusal}</p>}
      <CheckNote connection={connection} checking={checking} fieldId={fieldId} />
      {!checking && <RefusedNote connection={connection} fieldId={fieldId} />}
      {webhookHosts && <p id={`${fieldId}-hosts`} className="text-xs text-slate-600 [overflow-wrap:anywhere]">Accepted only on {webhookHosts.join(', ')}.</p>}
      {set && locked && <p className="text-xs text-slate-600">Disable the plugin before clearing this required connection.</p>}
    </div>
  );
}

function ConnectionRow({ connection, declared, help, helpUrl, actions, locked, webhookHosts, optional }: {
  connection: PluginConnectionView; help?: string; helpUrl: string | null; actions: PluginConnectionActions; locked: boolean;
  /** The connection as the manifest declares it: how its token is checked before it is saved. */
  declared?: DeclaredConnection;
  /** The plugin works without it: it does not keep the step to do or the badge from Enabled. */
  optional: boolean;
  /** The hosts a webhook URL connection (a token with `secretUrl`) accepts. */
  webhookHosts?: string[];
}) {
  return (
    <li data-testid="plugin-connection" data-state={connection.state} className="space-y-2 rounded-md border border-slate-200 p-3">
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-slate-900">{connection.label}</span>
        <span className="text-xs text-slate-500">{webhookHosts ? 'Webhook URL' : TYPE_LABELS[connection.type]}{connection.required ? ' · required to enable' : optional ? ' · optional' : ''}</span>
      </p>
      {help && <p className="text-slate-600 [overflow-wrap:anywhere]">{help}</p>}
      {helpUrl && <p className="text-xs"><ExternalLink href={helpUrl}>How to get it</ExternalLink></p>}
      {connection.type === 'oauth' ? (
        <>
          <ExtensionOAuthConnection name={connection.label} status={{ state: connection.state }} scopeDetailsAvailable={false} redirectUri={actions.redirectUri}
            busy={actions.oauthBusy(connection.name)} onConnect={() => actions.onConnect(connection.name)} onDisconnect={() => actions.onDisconnect(connection.name)} />
          {actions.signIn?.name === connection.name && actions.onRefreshSignIn && <PluginOAuthProgress attempt={actions.signIn} onRefresh={actions.onRefreshSignIn} />}
        </>
      ) : <SecretField connection={connection} declared={declared} actions={actions} locked={locked} webhookHosts={webhookHosts} />}
    </li>
  );
}

function needsSlackDefaultWebhookHint(pluginId: string, connections: readonly PluginConnectionView[]): boolean {
  return pluginId === 'slack' && !connections.some(connection => connection.name === 'default-webhook' && connection.state === 'connected');
}

/** Connect: one row per connection with its state and the action its type needs, then the URL of each webhook the plugin receives. */
export function PluginConnections({ step, view, actions, chatActions }: {
  step: PluginStepDisplay; view: PluginView; actions: PluginConnectionActions; chatActions?: ChatWebhookActions;
}) {
  const installed = Boolean(view.installation);
  const declared = view.manifest?.connections ?? [];
  // Optional connections left unset do not keep the step to do.
  const needed = neededConnections(view);
  const connections = chatWebhookConnections(view);
  const list = chatWebhookMode(view) ? view.chatWebhookDestinations : undefined;
  return (
    <PluginStep step={step}>
      {!installed && <p className="text-slate-500">Install the plugin first.</p>}
      {installed && connections.length === 0 && <p>This plugin needs no connections.</p>}
      {installed && connections.length > 0 && (
        <ul aria-label="Connections" className="space-y-3">
          {connections.map(connection => {
            const manifest = declared.find(c => c.name === connection.name);
            return (
              <ConnectionRow key={connection.name} connection={connection} declared={manifest} help={manifest?.help} helpUrl={safeHttpsUrl(manifest?.helpUrl)}
                actions={actions} locked={Boolean(view.installation?.enabled && connection.required)} webhookHosts={manifest?.secretUrl?.hosts} optional={!needed.includes(connection)} />
            );
          })}
        </ul>
      )}
      {list && needsSlackDefaultWebhookHint(view.id, connections) && (
        <p className="text-xs text-slate-600">Without a default webhook, unlisted repositories and instance-wide runner events won’t be posted.</p>
      )}
      {list && chatActions && <ChatWebhookDestinations key={view.installation?.installedAt} list={list} actions={chatActions} mappings={view.installation?.settings.repositoryDestinations} />}
      {installed && view.connections.some(c => c.type === 'oauth' && c.state !== 'connected') && (
        <p className="text-xs text-slate-600">After signing in with the provider, return here to check the saved connection status.</p>
      )}
      {installed && Boolean(view.manifest?.contributes.webhooks.length) && <PluginWebhookUrls pluginId={view.id} installed={installed} />}
    </PluginStep>
  );
}
