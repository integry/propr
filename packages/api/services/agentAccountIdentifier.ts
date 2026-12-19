import type { AgentConfig, CredentialFileReader } from '@propr/core';
import { getPiLoginProviders } from '@propr/shared';

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function email(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@<>\p{C}]+@[^\s@<>\p{C}]+\.[^\s@<>\p{C}]+$/u.test(value)
    ? value : undefined;
}

function uuid(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value) ? value : undefined;
}

// Display only. A decoded claim is never evidence of authentication.
function tokenEmail(token: unknown): string | undefined {
  if (typeof token !== 'string') return;
  const parts = token.split('.');
  if (parts.length !== 3) return;
  try {
    const claims = fields(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
    return email(claims.email) ?? email(fields(claims['https://api.openai.com/profile']).email);
  } catch { return undefined; }
}

type GrokWhoami = (session: string) => Promise<unknown>;

export async function grokWhoami(image: string, session: string): Promise<unknown> {
  const { executeDockerCommand } = await import('@propr/core');
  const result = await executeDockerCommand('docker', [
    'run', '--rm', '--interactive', '--pull=never', '--user', 'node', '--entrypoint', '/bin/sh', image,
    '-ec', 'umask 077; HOME=$(mktemp -d); export HOME; cd "$HOME"; mkdir .grok; cat >.grok/auth.json; exec timeout 6 grok whoami --format json',
  ], {
    stdinData: session, timeout: 9000, streamToRedis: false, streamStderrToRedis: false,
    costCapExempt: true, networkPolicyExempt: 'Read-only Grok account check in an isolated CLI home without repository code',
  });
  if (result.exitCode === 0) return JSON.parse(result.stdout);
}

function grokSession(auth: Fields) {
  const sessions = Object.entries(auth).filter(([issuer, entry]) =>
    (issuer === 'cursor::session' || issuer.startsWith('https://auth.x.ai::')) && fields(entry).key);
  if (sessions.length !== 1) return;
  return { issuer: sessions[0][0], login: fields(sessions[0][1]) };
}

async function grokAccount(read: () => Fields, whoami?: GrokWhoami): Promise<string | undefined> {
  const session = grokSession(read());
  if (!session) return;
  const { issuer, login } = session;
  const id = login.user_id;
  const fallback = email(login.email) ?? uuid(id)
    ?? (typeof id === 'string' && /^(?:[\w-]{1,32}\|)?user_[a-zA-Z0-9]{1,64}$/.test(id) ? id : undefined);
  const display = (identifier?: string) =>
    identifier && typeof id === 'string' && id.startsWith('google-oauth2|')
      ? `Google sign-in · ${identifier.replace(/^google-oauth2\|/, '')}` : identifier;
  if (!whoami || email(login.email) || typeof login.key !== 'string') return display(fallback);

  // One login, no host mounts, no refresh token. The CLI’s numeric userId is distinct from the OAuth subject.
  const allowed = ['key', 'auth_mode', 'expires_at', 'user_id', 'oidc_issuer', 'create_time'];
  const selected = Object.fromEntries(allowed.filter(k => typeof login[k] === 'string').map(k => [k, login[k]]));
  let address: string | undefined;
  try {
    const result = fields(await whoami(JSON.stringify({ [issuer]: selected })));
    const info = fields(result.userInfo);
    const compatible = info.userId == null || info.userId === id
      || (issuer === 'cursor::session' && typeof info.userId === 'number');
    if (result.isAuthenticated === true && compatible) address = email(info.email);
  } catch {
    // Older CLIs lack whoami. Keep the local identifier when the lookup fails.
  }
  const current = grokSession(read());
  if (current?.issuer !== issuer || current.login.key !== login.key || current.login.user_id !== id) return;
  return display(address ?? fallback);
}

// The CLI can show an email even when its portable credentials contain only a UUID.
// Keep the profile lookup on the manager-only health path, outside quota snapshots.
async function claudeIdentifier(json: (path: string) => Fields, fetchProfile: typeof fetch): Promise<string | undefined> {
  const currentLogin = () => {
    const env = fields(json('settings.json').env);
    if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return {};
    return fields(json('.credentials.json').claudeAiOauth);
  };
  const login = currentLogin();
  const token = login.accessToken;
  if (typeof token !== 'string' || !token) return;
  const id = uuid(login.accountUuid);
  const local = email(login.emailAddress) ?? email(login.email);
  if (local || !id) return local;
  let address: string | undefined;
  try {
    const response = await fetchProfile('https://api.anthropic.com/api/oauth/profile', {
      headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      redirect: 'error', signal: AbortSignal.timeout(2000),
    });
    if (response.ok) {
      const account = fields(fields(await response.json()).account);
      if (account.uuid === id) address = email(account.email);
    }
  } catch {
    // A profile failure must not change readiness or trigger a token refresh.
  }
  const current = currentLogin();
  if (current.accountUuid !== id || current.accessToken !== token) return;
  return address ?? id;
}

function defaultModelIdentifier(
  agent: AgentConfig, json: (path: string, store: 'config' | 'data') => Fields,
): string | undefined {
  // Only name the default model's provider, never the first account in a multi-login store.
  const model = agent.defaultModel || agent.supportedModels[0];
  const provider = agent.type === 'pi' ? getPiLoginProviders([], model)[0]
    : /^(?:[^:/]+:)?opencode-([^/]+)\/.+/.exec(model ?? '')?.[1];
  if (!provider) return;
  const auth = json('auth.json', agent.type === 'pi' ? 'config' : 'data');
  const login = fields(auth[provider]);
  if (login.type !== 'oauth' || !login.access) return;
  return email(login.email) ?? tokenEmail(login.access) ?? uuid(login.accountId);
}

export async function accountIdentifier(
  agent: AgentConfig, read: CredentialFileReader, fetchProfile: typeof fetch = fetch, whoami?: GrokWhoami,
): Promise<string | undefined> {
  function json(path: string, store: 'config' | 'data' = 'config'): Fields {
    const file = read(store, path);
    return file ? fields(JSON.parse(file.toString('utf8'))) : {};
  }

  switch (agent.type) {
    case 'codex': {
      const auth = json('auth.json');
      const tokens = fields(auth.tokens);
      if (auth.OPENAI_API_KEY || !tokens.access_token) return;
      return tokenEmail(tokens.id_token) ?? tokenEmail(tokens.access_token) ?? uuid(tokens.account_id);
    }
    case 'claude':
      return claudeIdentifier(json, fetchProfile);
    case 'antigravity': {
      const login = json('antigravity-cli/antigravity-oauth-token');
      if (!fields(login.token).access_token) return;
      return email(login.id_token_email);
    }
    case 'grok':
      return grokAccount(() => json('auth.json'), whoami);
    case 'opencode':
    case 'pi':
      return defaultModelIdentifier(agent, json);
    case 'vibe': {
      const login = json('credentials.json');
      if (!login.access_token) return;
      return email(login.email) ?? tokenEmail(login.id_token) ?? tokenEmail(login.access_token);
    }
    case 'dot':
      return undefined;
  }
}
