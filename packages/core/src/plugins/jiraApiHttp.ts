import { PluginSdkError, pluginHttpsUrlSettingProblem, type PluginHttpFetch, type PluginSettingValues } from '@propr/shared';
import { createPluginHttp, type PluginHttpOptions } from './pluginHttp.js';

const GATEWAY = 'api.atlassian.com';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const READ = /^\/rest\/api\/3\/(?:project\/search|project\/(?:[A-Za-z][A-Za-z0-9_]{0,254}|\d{1,18})\/statuses|issue\/\d{1,18}(?:\/transitions)?)$/;
const WRITE = /^\/rest\/api\/3\/issue\/\d{1,18}\/(?:comment|transitions)$/;

function route(settings: PluginSettingValues) {
  const site = settings.siteUrl;
  if (typeof site !== 'string' || pluginHttpsUrlSettingProblem({ hosts: ['*.atlassian.net'] }, site)) throw new PluginSdkError('invalid_input', 'Set a Jira Cloud site URL first');
  const mode = settings.tokenMode ?? 'classic';
  if (mode !== 'classic' && mode !== 'scoped') throw new PluginSdkError('invalid_input', 'Choose a Jira API token type');
  return { origin: new URL(site).origin, mode };
}

async function discover(origin: string, fetch: PluginHttpFetch): Promise<string> {
  const response = await fetch(origin + '/_edge/tenant_info', { headers: { accept: 'application/json' } });
  if (!response.ok) throw new PluginSdkError('http_failed', 'Could not discover the cloud ID from the configured Jira site');
  const body: unknown = await response.json().catch(() => null);
  const id = body && typeof body === 'object' && 'cloudId' in body ? body.cloudId : null;
  if (typeof id !== 'string' || !UUID.test(id)) throw new PluginSdkError('invalid_input', 'The Jira site did not return a valid cloud ID');
  return id.toLowerCase();
}

/** Per handler run. Only the built-in Jira api-token has this route; the gateway is never a general outbound host. */
export function jiraApiHttp(settings: PluginSettingValues, currentSettings: () => Promise<PluginSettingValues>) {
  let tenant: Promise<string> | undefined;
  return (connection?: string) => (options: PluginHttpOptions): PluginHttpFetch => {
    // The catalog declares the gateway as a potential destination, but only
    // this specific Basic connection in scoped mode can actually reach it.
    if (connection !== 'api-token') return createPluginHttp({ ...options, outboundHosts: options.outboundHosts.filter(host => host !== GATEWAY) });
    const { origin, mode } = route(settings);
    const authorize = async () => {
      await options.authorize?.();
      const current = route(await currentSettings());
      if (current.origin !== origin || current.mode !== mode) throw new PluginSdkError('unavailable', 'The Jira site or token type changed; retry with the current settings');
    };
    if (mode === 'classic') return createPluginHttp({ ...options, outboundHosts: [new URL(origin).hostname], authorize });
    if (!options.outboundHosts.some(host => host === GATEWAY) || options.credentialUse !== 'basic') throw new PluginSdkError('permission_denied', 'The Jira scoped-token gateway is not declared');
    // Fresh unauthenticated GET to the configured site: never forward the caller's headers, body or credentials.
    const anonymous = createPluginHttp({ outboundHosts: [new URL(origin).hostname], lookup: options.lookup, transport: options.transport, signal: options.signal, onDecision: options.onDecision, authorize });
    const authenticated = createPluginHttp({ ...options, outboundHosts: [GATEWAY], authorize });
    return async (input, init) => {
      let url: URL;
      try { url = new URL(input); } catch { throw new PluginSdkError('invalid_input', 'Expected a Jira API URL'); }
      const method = init?.method ?? 'GET';
      if (url.origin !== origin || url.username || url.password || url.hash ||
          !(method === 'GET' ? READ.test(url.pathname) : method === 'POST' && WRITE.test(url.pathname))) {
        throw new PluginSdkError('host_not_allowed', 'Not a supported Jira operation on the configured site');
      }
      tenant ??= discover(origin, anonymous);
      const id = await tenant;
      return authenticated('https://' + GATEWAY + '/ex/jira/' + id + url.pathname + url.search, init);
    };
  };
}
