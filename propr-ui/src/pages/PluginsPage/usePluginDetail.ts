import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { afterOAuthRefresh, closeOAuthTab, navigateOAuthTab, openOAuthTab, safeAuthorizationUrl, type PluginOAuthAttempt } from './pluginOAuthUi';
import { getExtensionLibrary } from '../../api/extensionProfilesApi';
import {
  approvePlugin, disconnectPluginOAuth, getPlugin, installPlugin, setPluginCommandWrite, setPluginConnection, setPluginEnabled, setPluginRepositories, setPluginSettings,
  addPluginChatDestination, removePluginChatDestination, removePluginOutboundEndpoint, savePluginOutboundEndpoint, setPluginSharedCommandOwner, startPluginOAuth, uninstallPlugin, type PluginView,
} from '../../api/pluginsApi';

/** The sign-in result page posts on this channel when the API shares the page's origin. */
const OAUTH_CHANNEL = 'propr-extension-oauth';
/** Connect stays available when the redirect URI could not be read; the API then explains a refusal. */
const UNKNOWN_REDIRECT = 'unknown';

/** Where a refusal is shown: settings and connection refusals go next to their fields, uninstall refusals in its confirmation. */
type Area = 'general' | 'settings' | 'uninstall' | 'connection' | 'endpoint' | 'chatDestination';
const NO_ERRORS: Record<Area, string> = { general: '', settings: '', uninstall: '', connection: '', endpoint: '', chatDestination: '' };
const message = (error: unknown) => (error instanceof Error ? error.message : 'Plugin operation unavailable.');

/** The redirect URI of the extension OAuth sign-in, read only when the plugin has an OAuth connection. */
function useRedirectUri(view: PluginView | null) {
  const needed = Boolean(view?.installation && view.connections.some(c => c.type === 'oauth'));
  const [redirectUri, setRedirectUri] = useState<string | null>(UNKNOWN_REDIRECT);
  useEffect(() => {
    if (!needed) return;
    let active = true;
    void getExtensionLibrary().then(result => { if (active && result.oauth) setRedirectUri(result.oauth.redirectUri); }).catch(() => {});
    return () => { active = false; };
  }, [needed]);
  return redirectUri;
}

/** Load one plugin and run each step's action, keeping the latest plugin read. */
export function usePluginDetail(id: string) {
  const [view, setView] = useState<PluginView | null>(null);
  const [loadError, setLoadError] = useState('');
  const [errors, setErrors] = useState<Record<Area, string>>(NO_ERRORS);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [oauthBusy, setOAuthBusy] = useState<string | null>(null);
  // The connection the latest secret save or clear was for: its refusal (a token the service rejected) is shown next to it.
  const [secretTarget, setSecretTarget] = useState<string | null>(null);
  const [signIn, setSignIn] = useState<PluginOAuthAttempt | null>(null);
  const installedAt = view?.installation?.installedAt;
  const installation = useRef(installedAt);
  installation.current = installedAt;
  const startingOAuth = useRef(false);
  const current = useRef(id);
  current.current = id;

  // Every read and every mutation boundary takes the next number; a read applies only while it is still the latest,
  // so a read started before (or during) a mutation never replaces the state that mutation returned.
  const sequence = useRef(0);
  // One plugin mutation at a time, claimed synchronously so a second click cannot start before the re-render.
  const mutating = useRef(false);

  const reload = useCallback(async () => {
    const at = ++sequence.current;
    const latest = () => current.current === id && sequence.current === at && !mutating.current;
    try {
      const { plugin } = await getPlugin(id);
      if (latest()) {
        setView(plugin); setLoadError('');
        return plugin;
      }
    } catch (error) {
      if (latest()) { setLoadError(message(error)); return null; }
    }
    return undefined;
  }, [id]);
  useEffect(() => { setView(null); setLoadError(''); void reload(); }, [reload]);

  const refreshSignIn = useCallback(async () => {
    const attempt = signIn;
    if (!attempt) return;
    const plugin = await reload();
    if (plugin === undefined) return;
    setSignIn(active => {
      if (active !== attempt) return active;
      return plugin ? afterOAuthRefresh(attempt, plugin) : { ...attempt, checked: 'unavailable' };
    });
  }, [reload, signIn]);

  // Same-origin callback messages are generic hints. A split-origin callback cannot reach our
  // BroadcastChannel or detached opener, so refresh on focus/return and offer an explicit check.
  useLayoutEffect(() => {
    if (!signIn || signIn.installedAt !== installedAt) return;
    const refresh = () => { if (document.visibilityState !== 'hidden') void refreshSignIn(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(OAUTH_CHANNEL);
    if (channel) channel.onmessage = refresh;
    return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); channel?.close(); };
  }, [installedAt, refreshSignIn, signIn]);

  const run = useCallback(async (work: () => Promise<{ plugin: PluginView }>, done: string, area: Area = 'general') => {
    if (mutating.current) return false;
    mutating.current = true; sequence.current += 1;
    setBusy(true); setErrors(NO_ERRORS); setNotice('');
    let failed = false;
    try {
      const { plugin } = await work();
      setView(plugin); setNotice(done);
      return true;
    } catch (error) {
      failed = true;
      setErrors(values => ({ ...values, [area]: message(error) }));
      return false;
    } finally {
      // Reads that started before or during the mutation are now stale.
      sequence.current += 1; mutating.current = false;
      setBusy(false);
      // A refused mutation returns no plugin: read the current state again instead of keeping a dropped read's gap.
      if (failed) void reload();
    }
  }, [reload]);

  /** Start at most one sign-in at a time, with a manual link if there is no usable pop-up. */
  const connectOAuth = useCallback(async (name: string) => {
    if (startingOAuth.current || mutating.current || installedAt === undefined) return;
    startingOAuth.current = true;
    const tab = openOAuthTab();
    const reconnect = view?.connections.find(connection => connection.name === name)?.state === 'connected';
    setSignIn(null); setOAuthBusy(name); setErrors(NO_ERRORS); setNotice('');
    try {
      const { authorizationUrl } = await startPluginOAuth(id, name);
      if (installation.current !== installedAt) { closeOAuthTab(tab); return; }
      const href = safeAuthorizationUrl(authorizationUrl);
      const fallbackUrl = navigateOAuthTab(tab, href) ? null : href;
      setSignIn({ name, installedAt, reconnect, fallbackUrl, checked: 'unchecked' });
    } catch (error) {
      closeOAuthTab(tab);
      setErrors(values => ({ ...values, general: `The sign-in could not start: ${message(error)}` }));
    } finally { startingOAuth.current = false; setOAuthBusy(null); }
  }, [id, installedAt, view]);
  const disconnectOAuth = useCallback(async (name: string) => {
    if (startingOAuth.current || mutating.current) return;
    setOAuthBusy(name);
    try {
      if (await run(() => disconnectPluginOAuth(id, name), 'Disconnected. Its stored tokens were deleted.')) {
        setSignIn(active => active?.name === name ? null : active);
      }
    } finally { setOAuthBusy(null); }
  }, [id, run]);

  return {
    view, loadError, errors, notice, busy, reload,
    redirectUri: useRedirectUri(view),
    // Another plugin mutation also holds the OAuth controls, so a disconnect cannot race it.
    oauthBusy: () => busy || oauthBusy !== null,
    signIn: signIn?.installedAt === installedAt ? signIn : null, refreshSignIn,
    connectOAuth, disconnectOAuth,
    install: (acknowledged: string[]) => run(() => installPlugin(id, acknowledged), 'Installed. Connect it, then enable it.'),
    approve: (acknowledged: string[]) => run(() => approvePlugin(id, acknowledged), 'Approved.'),
    setSecret: (name: string, value: string | null) => {
      if (mutating.current) return Promise.resolve(false);
      setSecretTarget(name);
      return run(() => setPluginConnection(id, name, value), value === null ? 'Connection cleared.' : 'Connection saved.', 'connection');
    },
    /** The refusal of the latest secret save or clear, with the connection it was for. */
    secretError: errors.connection && secretTarget ? { name: secretTarget, message: errors.connection } : null,
    setSettings: (settings: Parameters<typeof setPluginSettings>[1]) => run(() => setPluginSettings(id, settings), 'Settings saved.', 'settings'),
    clearChatDestinationError: () => setErrors(values => ({ ...values, chatDestination: '' })),
    addChatDestination: (payload: Parameters<typeof addPluginChatDestination>[1]) =>
      run(() => addPluginChatDestination(id, payload), 'Webhook destination added.', 'chatDestination'),
    removeChatDestination: (destinationId: string) =>
      run(() => removePluginChatDestination(id, destinationId), 'Webhook destination removed.', 'chatDestination'),
    clearOutboundError: () => setErrors(values => ({ ...values, endpoint: '' })),
    saveOutboundEndpoint: (endpointId: string | null, data: Parameters<typeof savePluginOutboundEndpoint>[2]) =>
      run(() => savePluginOutboundEndpoint(id, endpointId, data), endpointId ? 'Endpoint saved.' : 'Endpoint added.', 'endpoint'),
    removeOutboundEndpoint: (endpointId: string) =>
      run(() => removePluginOutboundEndpoint(id, endpointId), 'Endpoint removed.', 'endpoint'),
    setRepositories: (repositories: string[]) => run(() => setPluginRepositories(id, repositories), 'Repository limit saved.'),
    setEnabled: (enabled: boolean) => run(() => setPluginEnabled(id, enabled), enabled ? 'Enabled.' : 'Disabled. Its settings and connections are kept.'),
    uninstall: () => run(() => uninstallPlugin(id), 'Uninstalled.', 'uninstall'),
    setCommandWrite: (command: string, allowed: boolean) => run(() => setPluginCommandWrite(id, command, allowed),
      allowed ? `/${command} can now use write access, for commenters with write permission.` : `/${command} can no longer use write access.`),
    setSharedOwner: (command: string, owner: string | null) => run(() => setPluginSharedCommandOwner(id, command, owner),
      owner ? `/${command} now runs the chosen plugin when several offer it.` : `No plugin is chosen for /${command}.`),
  };
}
