import type { AgentType } from './modelDefinitions.js';
import { ANTIGRAVITY_TOKEN_FILE } from './antigravityKeyringLogin.js';
import { isPiKeyOnlyProvider } from './piProviders.js';
import { claudeCodeConnectorEnvironment, CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS } from './claudeCodeConnectors.js';

/**
 * Portable prefix used for credential directories created by ProPR.
 *
 * The saved value deliberately looks like a normal home-relative path so it is
 * understandable in configuration and UI output. Containerized deployments
 * map it to a host-visible ProPR data directory through
 * PROPR_MANAGED_CREDENTIALS_DIR.
 */
export const MANAGED_AGENT_CREDENTIALS_PREFIX = '~/.propr/agent-credentials';

const MANAGED_CONFIG_SUFFIXES = {
  claude: '.claude',
  codex: '.codex',
  antigravity: '.gemini',
  opencode: '.config/opencode',
  grok: '.grok',
  pi: '.pi/agent',
} as const satisfies Record<LoginableAgentType, string>;

const MANAGED_AGENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/**
 * Static, provider-owned pieces of an interactive agent login.
 *
 * Host paths and image tags are intentionally absent: callers must resolve
 * those from trusted local configuration rather than accepting them from a
 * browser or other remote client.
 */
export interface AgentLoginDescriptor {
  type: AgentType;
  containerConfigPath: string;
  command: readonly string[];
  environment?: Readonly<Record<string, string>>;
  /** OpenCode stores provider credentials outside its XDG config directory. */
  additionalCredentialStore?: 'opencode-data';
  /**
   * The login command needs a provider (Pi: `pi auth login <provider>`). The
   * provider and method are appended by buildAgentLoginCommand.
   */
  providerLogin?: true;
}

/** Options a caller may choose for a provider-scoped login (Pi). */
export interface AgentLoginOptions {
  /** Provider to sign in to, e.g. `anthropic`. */
  provider?: string;
  /** Save an API key for the provider instead of signing in with an account. */
  apiKey?: boolean;
}

// agy 1.5.27 opens the sign-in menu on a clean interactive launch and keeps
// running after sign-in. A wide, plain PTY keeps its OAuth URL on one line for
// the dashboard's text terminal. Quit once agy writes a fresh file token.
const ANTIGRAVITY_LOGIN_COMMAND = `
stty rows 32 cols 1024 || exit 1
token="$HOME/.gemini/${ANTIGRAVITY_TOKEN_FILE}"
token_stamp() {
  [ -f "$token" ] && [ -s "$token" ] && stat -Lc '%i:%s:%y' "$token" 2>/dev/null
}
baseline=$(token_stamp)
token_changed() {
  current=$(token_stamp) && [ "$current" != "$baseline" ]
}
agy <&0 &
agy_pid=$!
trap 'kill "$agy_pid" 2>/dev/null; wait "$agy_pid" 2>/dev/null' EXIT
trap 'exit 143' TERM
while kill -0 "$agy_pid" 2>/dev/null; do
  if token_changed; then exit 0; fi
  sleep 1
done
wait "$agy_pid" || exit $?
if ! token_changed; then
  echo 'Antigravity login finished without writing an OAuth token.' >&2
  exit 1
fi
`;

// OpenCode 2's background service writes service.json in the config bind,
// which need not be writable by the login user. A private server keeps the
// selected XDG data store for credentials without needing that service file.
// Probe inside the image (1.x has no --standalone), never reading the PTY.
//
// OpenCode 2 keeps the login as a row of opencode.db, whose fresh schema is
// over the 1 MiB a returned login file may be. A remote login (a disposable
// home, never a user's own store) sets OPENCODE_LOGIN_COMPACT_ENV, and the
// database is then cut down to the credential store the runs read.
const OPENCODE_LOGIN_COMMAND = `
version="$(opencode --version </dev/null)" || exit $?
case "$version" in
  1.*|"opencode v1."*) exec opencode auth login ;;
esac
opencode auth login --standalone || exit $?
if [ "\${PROPR_OPENCODE_LOGIN_COMPACT:-}" = 1 ]; then
  python3 -I -B /opt/propr/opencode-credentials.py compact "$HOME/.local/share/opencode/opencode.db" || exit $?
fi
`;

/** Set in a remote login's environment: the OpenCode 2 login database is compacted (see OPENCODE_LOGIN_COMMAND). */
export const OPENCODE_LOGIN_COMPACT_ENV = 'PROPR_OPENCODE_LOGIN_COMPACT';

export const AGENT_LOGIN_DESCRIPTORS = {
  claude: {
    type: 'claude',
    containerConfigPath: '/home/node/.claude',
    // Use the root option before the auth subcommand. The pinned CLI loads
    // inline settings before auth dispatch; an env-only denial is insufficient.
    command: ['claude', ...CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS, 'auth', 'login'],
    // Claude Code 2.1+ prints a compacted `oauth/authorize?<scopes><challenge>`
    // sign-in link by default; ask for the full URL (client_id, redirect_uri,
    // code_challenge and state) so the link in the session output is the one
    // the CLI's own OAuth flow is waiting on, on every runtime.
    environment: {
      CLAUDE_CODE_FULL_SIGN_IN_LINK: '1',
      ...claudeCodeConnectorEnvironment('claude'),
    },
  },
  codex: {
    type: 'codex',
    containerConfigPath: '/home/node/.codex',
    command: ['codex', 'login', '--device-auth'],
  },
  antigravity: {
    type: 'antigravity',
    containerConfigPath: '/home/node/.gemini',
    command: ['/bin/bash', '-c', ANTIGRAVITY_LOGIN_COMMAND],
    environment: {
      ANTIGRAVITY_CLI: '1',
      ANTIGRAVITY_CLI_TRUST_WORKSPACE: 'true',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      TERM: 'dumb',
    },
  },
  opencode: {
    type: 'opencode',
    containerConfigPath: '/home/node/.config/opencode',
    command: ['/bin/sh', '-c', OPENCODE_LOGIN_COMMAND],
    additionalCredentialStore: 'opencode-data',
  },
  grok: { type: 'grok', containerConfigPath: '/home/node/.grok', command: ['grok', 'login', '--device-auth'] },
  pi: {
    type: 'pi',
    containerConfigPath: '/home/node/.pi/agent',
    // pi-entrypoint.sh's login mode points PI_CODING_AGENT_DIR at the mounted
    // credential dir instead of a disposable copy, so the login is kept.
    command: ['pi', 'auth', 'login'],
    environment: {
      // Remote login launches the CLI directly as node.
      PI_CODING_AGENT_DIR: '/home/node/.pi/agent',
      PROPR_PI_LOGIN: '1',
      PROPR_PI_SOURCE_DIR: '/home/node/.pi/agent',
    },
    providerLogin: true,
  },
} as const satisfies Partial<Record<AgentType, AgentLoginDescriptor>>;

export type LoginableAgentType = keyof typeof AGENT_LOGIN_DESCRIPTORS;

export const LOGINABLE_AGENT_TYPES = Object.freeze(
  Object.keys(AGENT_LOGIN_DESCRIPTORS) as LoginableAgentType[],
);

export function isAgentLoginSupported(type: AgentType): type is LoginableAgentType {
  return Object.prototype.hasOwnProperty.call(AGENT_LOGIN_DESCRIPTORS, type);
}

export function getAgentLoginDescriptor(type: AgentType): AgentLoginDescriptor | undefined {
  return isAgentLoginSupported(type) ? AGENT_LOGIN_DESCRIPTORS[type] : undefined;
}

/** Pi provider ids: lowercase letters, digits, dots, dashes and underscores. */
const PI_LOGIN_PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidAgentLoginProvider(provider: string): boolean {
  return PI_LOGIN_PROVIDER_RE.test(provider);
}

/**
 * Providers named by an agent's Pi models, default model first, without
 * duplicates. Accepts ProPR and native Pi model references.
 */
export function getPiLoginProviders(models: readonly string[], defaultModel?: string): string[] {
  const providers: string[] = [];
  for (const model of [defaultModel, ...models]) {
    const match = model ? /^([^/]+)\/.+/.exec(model.trim().replace(/^(?:[^:/]+:)?pi-/i, '')) : null;
    const provider = match?.[1].toLowerCase();
    if (provider && isValidAgentLoginProvider(provider) && !providers.includes(provider)) providers.push(provider);
  }
  return providers;
}

/**
 * A Pi model id with its provider lowercased (`pi-OpenRouter/Qwen` →
 * `pi-openrouter/Qwen`). Pi provider ids are lowercase, and the login, the
 * credential check and `pi --model` all compare them that way; the model part
 * keeps its case. Other ids are returned trimmed and otherwise unchanged.
 */
export function normalizePiModelId(modelId: string): string {
  const trimmed = modelId.trim();
  const match = /^((?:[^:/]+:)?)pi-([^/]+)(\/.*)$/i.exec(trimmed);
  return match ? `${match[1]}pi-${match[2].toLowerCase()}${match[3]}` : trimmed;
}

/**
 * The login method a provider-scoped login (Pi) uses: the provider id
 * lowercased, and an API key when asked for or when the provider is a known
 * key-only one (e.g. `google`), whose account login cannot authenticate it.
 * Other logins take their options unchanged.
 */
export function resolveAgentLoginOptions(
  descriptor: AgentLoginDescriptor,
  options: AgentLoginOptions = {},
): AgentLoginOptions {
  if (!descriptor.providerLogin) return options;
  const provider = options.provider?.trim().toLowerCase();
  if (!provider) return options.apiKey ? { apiKey: true } : {};
  return { provider, ...((options.apiKey === true || isPiKeyOnlyProvider(provider)) && { apiKey: true }) };
}

/**
 * The full command for a login. Provider-scoped logins (Pi) require a valid
 * provider and always use the headless flow: `--no-browser` for an account
 * (device code, or a pasted redirect URL), `--api-key` to save a key, which
 * known key-only providers always use.
 */
export function buildAgentLoginCommand(
  descriptor: AgentLoginDescriptor,
  options: AgentLoginOptions = {},
): string[] {
  if (!descriptor.providerLogin) {
    if (options.provider || options.apiKey) {
      throw new Error(`${descriptor.type} login does not take a provider or API key option`);
    }
    return [...descriptor.command];
  }
  const { provider, apiKey } = resolveAgentLoginOptions(descriptor, options);
  if (!provider) throw new Error(`${descriptor.type} login requires a provider`);
  if (!isValidAgentLoginProvider(provider)) {
    throw new Error('Provider must use lowercase letters, numbers, dots, dashes or underscores');
  }
  return [...descriptor.command, provider, apiKey ? '--api-key' : '--no-browser'];
}

/**
 * Return the isolated config path for a ProPR-managed agent account.
 *
 * Each agent id gets its own home-like directory tree. Keeping OpenCode's
 * .config and .local layouts under the same agent directory lets its separate
 * auth data store be inferred without a provider-wide HOST_* override.
 */
export function getManagedAgentConfigPath(
  agentId: string,
  type: LoginableAgentType,
): string {
  if (!MANAGED_AGENT_ID_RE.test(agentId)) {
    throw new Error('Managed agent credential paths require a safe agent id');
  }
  return `${MANAGED_AGENT_CREDENTIALS_PREFIX}/${agentId}/${MANAGED_CONFIG_SUFFIXES[type]}`;
}

/**
 * Return the validated path below MANAGED_AGENT_CREDENTIALS_PREFIX.
 *
 * An exact generated layout is required so callers can safely join the result
 * to a deployment-specific host root without allowing path traversal.
 */
export function getManagedAgentConfigRelativePath(configPath: string): string | undefined {
  const prefix = `${MANAGED_AGENT_CREDENTIALS_PREFIX}/`;
  if (!configPath.startsWith(prefix)) return undefined;
  const relativePath = configPath.slice(prefix.length);
  const separator = relativePath.indexOf('/');
  if (separator <= 0) return undefined;
  const agentId = relativePath.slice(0, separator);
  const suffix = relativePath.slice(separator + 1);
  if (!MANAGED_AGENT_ID_RE.test(agentId)) return undefined;
  return Object.values(MANAGED_CONFIG_SUFFIXES).includes(
    suffix as (typeof MANAGED_CONFIG_SUFFIXES)[keyof typeof MANAGED_CONFIG_SUFFIXES],
  )
    ? relativePath
    : undefined;
}

export function isManagedAgentConfigPath(configPath: string): boolean {
  return getManagedAgentConfigRelativePath(configPath) !== undefined;
}
