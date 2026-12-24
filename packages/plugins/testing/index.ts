import { createHmac } from 'node:crypto';
import {
  defaultPluginSettings, pluginCommandTaskInstruction, type PluginManifest,
  PLUGIN_CONNECTION_URL, PLUGIN_PERMISSIONS, PLUGIN_PROPR_OPERATIONS, PLUGIN_STATE_LIMITS, checkedPluginStatePairChanges, PluginSdkError, pluginOutboundHosts, pluginSecretUrlProblem,
  type PluginConnection, type PluginContext, type PluginHttpRequestInit, type PluginHttpResponse, type PluginJsonValue, type PluginLogLevel, type PluginLogLine,
  type PluginPermission, type PluginProprClient, type PluginProprOperation, type PluginSettings, type PluginSettingValues,
} from '@propr/shared';

/**
 * A fake `ctx` for plugin unit tests: `ctx.propr` calls are recorded (and
 * answered by the test), `ctx.http` answers from scripted responses, state is
 * in memory with the real limits and log lines are captured. Like the real
 * context, a call outside the granted permissions or the repository limit
 * throws a `PluginSdkError`, and so does a request to a host the plugin does
 * not list or over plain HTTP. A request with a `signature` is signed as the
 * real `ctx.http` signs it, with the connection's secret from `secrets`. A
 * request through a secret URL connection (`connectionDefinitions` with
 * `secretUrl`) must name `PLUGIN_CONNECTION_URL`; it is sent to, and recorded
 * with, the connection's URL from `secrets`, checked against its hosts.
 */

export interface RecordedProprCall { operation: PluginProprOperation; args: unknown[] }
/** A request as sent: `init.headers` include the signature header of a signed request; `url` is a secret URL connection's stored URL. */
export interface RecordedHttpRequest { url: string; init: PluginHttpRequestInit; connection: string | null }
export interface ScriptedHttpResponse { status?: number; headers?: Record<string, string>; body?: string; json?: PluginJsonValue }
type Matcher = string | RegExp | ((url: string, init: PluginHttpRequestInit) => boolean);
type Answers = { [K in PluginProprOperation]?: (...args: Parameters<PluginProprClient[K]>) => Awaited<ReturnType<PluginProprClient[K]>> | Promise<Awaited<ReturnType<PluginProprClient[K]>>> };

export interface TestPluginContextOptions {
  pluginId?: string;
  settings?: PluginSettingValues;
  /** Repositories the installation is limited to; null (the default) for all. */
  repositories?: string[] | null;
  /** Granted permissions; every permission by default. */
  grantedPermissions?: readonly PluginPermission[];
  /** The manifest's `outboundHosts`; any host when omitted (and `outboundHostsFromSettings` is too). */
  outboundHosts?: readonly string[];
  /** The manifest's `outboundHostsFromSettings`: the hosts of these URL settings in `settings` are allowed too. */
  outboundHostsFromSettings?: readonly string[];
  /** The manifest's setting definitions: a URL setting's `hosts` limit the hosts derived from it, as in the real context. */
  settingDefinitions?: PluginSettings['properties'];
  /** Connection names `ctx.http(connection)` accepts; any when omitted. */
  connections?: readonly string[];
  /**
   * Secrets of `signing_secret` connections, by name: a request with a
   * `signature` is signed with its connection's secret. For a secret URL
   * connection, its stored URL.
   */
  secrets?: Record<string, string>;
  /** The manifest's connections: those with `secretUrl` send to their URL in `secrets`. */
  connectionDefinitions?: readonly PluginConnection[];
  /** Answers to `ctx.propr` calls; an unanswered call resolves with a minimal placeholder. */
  propr?: Answers;
  /** Initial state. */
  state?: Record<string, PluginJsonValue>;
  /**
   * Secret inputs of the call (a runner provider's enrolment token and instance
   * URL): as in the real context, `ctx.state` refuses a value containing one
   * and log lines show them redacted.
   */
  secretInputs?: readonly string[];
}

export interface TestPluginContext {
  ctx: PluginContext;
  /** Every `ctx.propr` call that passed the permission and repository checks, in order. */
  calls: RecordedProprCall[];
  /** Every `ctx.http` request, in order. */
  requests: RecordedHttpRequest[];
  logs: PluginLogLine[];
  state: Map<string, PluginJsonValue>;
  /** Answer requests matching `matcher` (a URL prefix, a pattern or a predicate) with `response`; the newest script wins. */
  respond(matcher: Matcher, response: ScriptedHttpResponse | ((url: string, init: PluginHttpRequestInit) => ScriptedHttpResponse)): void;
}

const placeholders: { [K in PluginProprOperation]: (...args: never[]) => unknown } = {
  getPullRequest: (repository: string, number: number) => ({ repository, number, title: '', state: 'open', url: '', labels: [], author: null, createdAt: '', updatedAt: '', draft: false, merged: false, headRef: '', baseRef: '', headSha: '' }),
  getIssue: (repository: string, number: number) => ({ repository, number, title: '', state: 'open', url: '', labels: [], author: null, createdAt: '', updatedAt: '' }),
  getTask: (taskId: string) => ({ taskId, repository: 'owner/repo', kind: 'implementation', issueNumber: null, prNumber: null, state: null, model: null, createdAt: '' }),
  getLinkedWork: () => ({ state: 'none' }),
  followUpLinkedWork: () => ({ state: 'unavailable' }),
  listEvents: () => [],
  createIssue: (repository: string) => ({ repository, number: 1, url: '' }),
  createTask: (repository: string, issueNumber: number) => ({ repository, issueNumber, jobId: `issue-${repository.replace('/', '-')}-${issueNumber}` }),
  commentOnPullRequest: (repository: string, number: number) => ({ repository, number, id: 1, url: '' }),
  commentOnIssue: (repository: string, number: number) => ({ repository, number, id: 1, url: '' }),
  addLabel: () => undefined,
  removeLabel: () => undefined,
};

function matches(matcher: Matcher, url: string, init: PluginHttpRequestInit): boolean {
  if (typeof matcher === 'string') return url.startsWith(matcher);
  if (matcher instanceof RegExp) return matcher.test(url);
  return matcher(url, init);
}

function response(url: string, scripted: ScriptedHttpResponse): PluginHttpResponse {
  const status = scripted.status ?? 200;
  const text = scripted.json !== undefined ? JSON.stringify(scripted.json) : scripted.body ?? '';
  const headers = Object.fromEntries(Object.entries({ ...(scripted.json !== undefined ? { 'content-type': 'application/json' } : {}), ...scripted.headers }).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, ok: status >= 200 && status < 300, url, headers, text: async () => text, json: async <T>() => JSON.parse(text) as T };
}

/** Sign a request as the real `ctx.http` does: `prefix` + hex HMAC-SHA256 of `<timestamp>.<body>` (or the body). */
function signed(init: PluginHttpRequestInit, connection: string | undefined, secrets: Record<string, string> | undefined): PluginHttpRequestInit {
  const secret = connection !== undefined && secrets && Object.hasOwn(secrets, connection) ? secrets[connection] : undefined;
  if (init.signature === undefined) {
    if (secret !== undefined) throw new PluginSdkError('invalid_input', 'Requests with a signing_secret connection need a signature');
    return init;
  }
  if (secret === undefined) throw new PluginSdkError(connection === undefined ? 'invalid_input' : 'connection_unavailable', 'signature needs a signing_secret connection with a secret');
  const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const { header, prefix = '', timestampHeader } = init.signature;
  const timestamp = timestampHeader === undefined ? undefined : headers[timestampHeader.toLowerCase()];
  if (timestampHeader !== undefined && timestamp === undefined) throw new PluginSdkError('invalid_input', `signature.timestampHeader names ${timestampHeader}, which the request does not set`);
  const body = init.json !== undefined ? JSON.stringify(init.json) : init.body ?? '';
  const hmac = createHmac('sha256', secret);
  if (timestamp !== undefined) hmac.update(`${timestamp}.`);
  hmac.update(body);
  return { ...init, headers: { ...headers, [header.toLowerCase()]: `${prefix}${hmac.digest('hex')}` } };
}

function stateStore(state: Map<string, PluginJsonValue>, secrets: readonly string[] = []): PluginContext['state'] {
  const size = (skip?: string) => [...state].reduce((sum, [key, value]) => (key === skip ? sum : sum + Buffer.byteLength(JSON.stringify(value))), 0);
  const check = (key: unknown) => {
    if (typeof key !== 'string' || !key.length || key.length > PLUGIN_STATE_LIMITS.keyLength || !/^[\x21-\x7e]+$/.test(key)) throw new PluginSdkError('invalid_input', 'Invalid state key');
    return key;
  };
  const put = (key: string, value: PluginJsonValue) => {
    check(key);
    const text = `${key}\u0000${JSON.stringify(value) ?? ''}`;
    if (secrets.some(secret => secret && (text.includes(secret) || text.includes(encodeURIComponent(secret)) || text.includes(Buffer.from(secret).toString('base64'))))) {
      throw new PluginSdkError('invalid_input', 'ctx.state cannot store the enrolment token or the instance URL of a runner provider call');
    }
    const bytes = Buffer.byteLength(JSON.stringify(value) ?? '');
    if (bytes > PLUGIN_STATE_LIMITS.valueBytes) throw new PluginSdkError('state_limit', 'State value too large');
    if (!state.has(key) && state.size + 1 > PLUGIN_STATE_LIMITS.keys) throw new PluginSdkError('state_limit', 'Too many state keys');
    if (size(key) + bytes > PLUGIN_STATE_LIMITS.totalBytes) throw new PluginSdkError('state_limit', 'State too large');
    state.set(key, structuredClone(value));
  };
  return {
    get: async <T extends PluginJsonValue = PluginJsonValue>(key: string) => structuredClone(state.get(check(key))) as T | undefined,
    async set(key, value) { put(key, value); },
    // Read and write with no await between them: atomic, like ProPR's store.
    async update(key, change) {
      const next = change(structuredClone(state.get(check(key))));
      if (next !== undefined) put(key, next);
      return structuredClone(state.get(key));
    },
    async updatePair(keys,change) {
      if(!Array.isArray(keys)||keys.length!==2||keys[0]===keys[1]||typeof change!=='function')throw new PluginSdkError('invalid_input','updatePair needs two distinct keys and a synchronous callback');
      const [first,second]=keys.map(check);
      const changes=checkedPluginStatePairChanges(change([structuredClone(state.get(first)),structuredClone(state.get(second))]));
      if(!changes)return;
      const before=new Map(state);
      const actions=[{key:first,change:changes[0]},{key:second,change:changes[1]}];
      try{
        for(const item of actions)if(item.change!==undefined)state.delete(item.key);
        for(const item of actions)if(item.change?.kind==='set')put(item.key,item.change.value);
      }catch(error){state.clear();for(const [key,value] of before)state.set(key,value);throw error;}
    },
    delete: async key => state.delete(check(key)),
    keys: async (prefix = '') => [...state.keys()].filter(key => key.startsWith(prefix)).sort(),
  };
}

export function createTestPluginContext(options: TestPluginContextOptions = {}): TestPluginContext {
  const granted = options.grantedPermissions ?? PLUGIN_PERMISSIONS;
  const limit = options.repositories?.map(r => r.toLowerCase()) ?? null;
  const allowed = (repository: unknown) => !limit || (typeof repository === 'string' && limit.includes(repository.toLowerCase()));
  /** An unanswered call's placeholder; a placeholder task belongs to a repository inside the limit. */
  const placeholder = (operation: PluginProprOperation, args: unknown[]) => {
    const value = (placeholders[operation] as (...a: unknown[]) => unknown)(...args);
    return operation === 'getTask' && options.repositories?.length ? { ...(value as object), repository: options.repositories[0] } : value;
  };
  const calls: RecordedProprCall[] = []; const requests: RecordedHttpRequest[] = []; const logs: PluginLogLine[] = [];
  const state = new Map(Object.entries(structuredClone(options.state ?? {})));
  const scripts: { matcher: Matcher; answer: ScriptedHttpResponse | ((url: string, init: PluginHttpRequestInit) => ScriptedHttpResponse) }[] = [];

  const propr = Object.fromEntries((Object.keys(PLUGIN_PROPR_OPERATIONS) as PluginProprOperation[]).map(operation => [operation, async (...args: unknown[]) => {
    const permission = PLUGIN_PROPR_OPERATIONS[operation];
    if (!granted.includes(permission)) throw new PluginSdkError('permission_denied', `${operation} needs the ${permission} permission`);
    const repository = operation === 'getTask' ? null : operation === 'listEvents' ? (args[0] as { repository?: string })?.repository : args[0];
    if (typeof repository === 'string' && !allowed(repository)) throw new PluginSdkError('repository_not_allowed', `This plugin is not enabled for ${repository}`);
    const call: RecordedProprCall = { operation, args: structuredClone(args) };
    calls.push(call);
    const answer = options.propr?.[operation] as ((...a: unknown[]) => unknown) | undefined;
    const result = await (answer ? answer(...args) : placeholder(operation, args));
    if (operation === 'getTask') {
      // Like the real getTask: the task's repository is known only once it is read, and a task outside the limit is not returned.
      if (!result) throw new PluginSdkError('not_found', 'Task not found');
      if (!allowed((result as { repository?: unknown }).repository)) {
        // Refused by the repository check, so not one of `calls`.
        calls.splice(calls.indexOf(call), 1);
        throw new PluginSdkError('repository_not_allowed', 'This plugin is not enabled for the task\'s repository');
      }
    }
    return result;
  }])) as unknown as PluginProprClient;

  // The manifest's hosts and those of its URL settings, as the real context derives them; any host when neither is given.
  const hosts = options.outboundHosts || options.outboundHostsFromSettings
    ? pluginOutboundHosts({ outboundHosts: [...options.outboundHosts ?? []], outboundHostsFromSettings: [...options.outboundHostsFromSettings ?? []], settings: options.settingDefinitions ? { properties: options.settingDefinitions } : undefined }, options.settings ?? {})
    : null;
  const http = (connection?: string) => {
    if (connection !== undefined && options.connections && !options.connections.includes(connection)) throw new PluginSdkError('connection_unavailable', `No connection ${connection}`);
    const definition = options.connectionDefinitions?.find(c => c.name === connection);
    const secretUrl = definition?.type === 'token' ? definition.secretUrl : undefined;
    return async (url: string, init: PluginHttpRequestInit = {}) => {
      if (secretUrl) {
        // Like the real context: the handler names the placeholder, the request goes to the stored URL, checked against the connection's hosts.
        if (url !== PLUGIN_CONNECTION_URL) throw new PluginSdkError('invalid_input', `A secret URL connection sends to its stored URL: pass ${PLUGIN_CONNECTION_URL} as the URL`);
        if (init.signature !== undefined) throw new PluginSdkError('invalid_input', 'signature needs a signing_secret connection');
        const stored = connection !== undefined && options.secrets && Object.hasOwn(options.secrets, connection) ? options.secrets[connection] : undefined;
        if (stored === undefined) throw new PluginSdkError('connection_unavailable', `Connection ${connection} is not set`);
        const problem = pluginSecretUrlProblem(secretUrl, stored);
        if (problem) throw new PluginSdkError('host_not_allowed', `The stored URL is not allowed: ${problem}`);
        requests.push({ url: stored, init: structuredClone(init), connection: connection ?? null });
        const script = [...scripts].reverse().find(s => matches(s.matcher, stored, init));
        if (!script) throw new PluginSdkError('http_failed', `No scripted response for ${init.method ?? 'GET'} the URL of ${connection}`);
        return response(PLUGIN_CONNECTION_URL, typeof script.answer === 'function' ? script.answer(stored, init) : script.answer);
      }
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new PluginSdkError('invalid_input', 'Invalid URL'); }
      if (parsed.protocol !== 'https:') throw new PluginSdkError('insecure_url', 'Only https:// URLs are allowed');
      if (hosts && !hosts.includes(parsed.hostname)) throw new PluginSdkError('host_not_allowed', `${parsed.hostname} is not an outbound host`);
      const sent = signed(init, connection, options.secrets);
      requests.push({ url, init: structuredClone(sent), connection: connection ?? null });
      const script = [...scripts].reverse().find(s => matches(s.matcher, url, sent));
      if (!script) throw new PluginSdkError('http_failed', `No scripted response for ${init.method ?? 'GET'} ${url}`);
      return response(url, typeof script.answer === 'function' ? script.answer(url, sent) : script.answer);
    };
  };

  const secrets = (options.secretInputs ?? []).filter(Boolean);
  const redact = (text: string) => secrets.reduce((value, secret) => value.split(secret).join('[REDACTED]'), text);
  const write = (level: PluginLogLevel) => (message: string, fields?: Record<string, unknown>) => {
    logs.push({ level, message: redact(String(message)), ...(fields ? { fields: JSON.parse(redact(JSON.stringify(fields))) as Record<string, PluginJsonValue> } : {}), at: Date.now() });
  };

  const ctx: PluginContext = {
    pluginId: options.pluginId ?? 'test-plugin',
    settings: structuredClone(options.settings ?? {}),
    repositories: options.repositories ? [...options.repositories] : null,
    propr, http, state: stateStore(state, options.secretInputs),
    log: { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') },
    signal: new AbortController().signal,
  };
  return { ctx, calls, requests, logs, state, respond: (matcher, answer) => { scripts.push({ matcher, answer }); } };
}

export interface TestCommandInstructionOptions {
  /** The installation's saved settings; the manifest defaults when omitted. */
  settings?: PluginSettingValues;
  /** The comment's repository (`owner/repo`); `owner/repo` by default. */
  repository?: string;
  /** What follows the command name on the comment's first line. */
  argument?: string;
  author?: string;
}

/**
 * The task instruction ProPR queues for a `prompt` command of `manifest`, built
 * as command intake builds it: for testing a declarative plugin's commands at
 * the prompt-construction level (what the instruction states for given
 * settings and argument). Throws when the plugin has no such prompt command.
 */
export function testCommandInstruction(manifest: PluginManifest, command: string, options: TestCommandInstructionOptions = {}): string {
  const found = manifest.contributes.commands.find(c => c.name === command);
  if (!found || found.kind !== 'prompt') throw new Error(`${manifest.id} has no prompt command /${command}`);
  return pluginCommandTaskInstruction(manifest, found, {
    argument: options.argument ?? '', author: options.author,
    settings: options.settings ?? defaultPluginSettings(manifest.settings), repository: options.repository ?? 'owner/repo',
  });
}

export * from './runnerProvider.js';
