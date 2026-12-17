import type { AgentConfig } from '../../api/proprApi';

export type AgentLoginMethod = 'google' | 'sso' | 'cloud-project' | 'cursor' | 'grok';

export type AgentLoginPrompt =
  | { kind: 'waiting' }
  | { kind: 'terminal' }
  | { kind: 'claude' | 'anthropic'; url: string }
  | { kind: 'codex' | 'github-device'; url: string; code: string }
  | { kind: 'antigravity'; selected: AgentLoginMethod; variant: 'enterprise' | 'cloud-project' }
  | { kind: 'grok'; selected: AgentLoginMethod }
  | { kind: 'openrouter'; url: string }
  | { kind: 'github-copilot' };

const CLAUDE_START = 'Opening browser to sign in';
const CLAUDE_FALLBACK = /^If the browser didn['’]t open, visit:$/;
const CLAUDE_CODE = /^Paste code here if prompted\s*>$/;
const CLAUDE_QUERY_KEYS = new Set([
  'code', 'client_id', 'response_type', 'redirect_uri', 'scope',
  'code_challenge', 'code_challenge_method', 'state',
]);
const CODEX_START = 'Follow these steps to sign in with ChatGPT using device code authorization:';
const CODEX_LINK_INSTRUCTION = '1. Open this link in your browser and sign in to your account';
const CODEX_URL = 'https://auth.openai.com/codex/device';
const GITHUB_DEVICE_URL = 'https://github.com/login/device';
const CODEX_WARNING = 'Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.';

// Known entrypoint notices, not provider directions. Any other non-empty text
// remains available through the terminal rather than being silently swallowed.
const ENTRYPOINT_LINES = [
  /^Warning: GH_TOKEN environment variable not set\.?$/,
  /^GitHub operations may fail\.?$/,
  /^Warning: Running as UID \d+ instead of expected \d+$/,
  /^Setting up GitHub CLI wrapper to filter operational comments$/,
  /^Skipping workspace chown to avoid mutating host bind-mount ownership$/,
  /^Executing command: /,
  /^Switching to node user\.\.\.$/,
  /^(?:OpenCode|Claude|Antigravity|Grok|Codex|Pi) config directory (?:available|mounted) at /,
  /^Skipping OpenCode config ownership changes to avoid mutating host bind mounts$/,
  /^Contents of \S+:?$/,
  /^Creating missing directory: /,
  /^total \d+$/,
  /^[-dlcbps][-rwxsStT]{9}[.+@]?\s/,
];

function hasClaudeClientParameters(params: URLSearchParams): boolean {
  const keys = [...params.keys()];
  return new Set(keys).size === keys.length && keys.every(key => CLAUDE_QUERY_KEYS.has(key))
    && params.get('redirect_uri') === 'https://platform.claude.com/oauth/code/callback'
    && params.get('response_type') === 'code'
    && Boolean(params.get('client_id') && params.get('state') && params.get('code_challenge'))
    && params.get('code_challenge_method') === 'S256';
}

function claudeAuthorizationUrl(value: string): string | undefined {
  if (!/^https:\/\/[\w.-]+\/[^\s]+$/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port || url.hash) return undefined;
    if (url.origin === 'https://claude.ai' && url.pathname === '/oauth/authorize' && /^\?[\w-]{12,}$/.test(url.search)) {
      return url.href;
    }

    const providerPath = (url.origin === 'https://claude.com' && url.pathname === '/cai/oauth/authorize')
      || (url.origin === 'https://claude.ai' && url.pathname === '/oauth/authorize');
    if (providerPath && hasClaudeClientParameters(url.searchParams)) return url.href;
  } catch { /* An incomplete or different prompt belongs in the terminal. */ }
  return undefined;
}

function openRouterAuthorizationUrl(value: string, displayedCallback: string): string | undefined {
  if (!/^https:\/\/[\w.-]+\/[^\s]+$/.test(value)) return undefined;
  try {
    const url = new URL(value);
    const callback = new URL(displayedCallback);
    const keys = [...url.searchParams.keys()];
    if (url.origin === 'https://openrouter.ai' && url.pathname === '/auth'
      && !url.username && !url.password && !url.port && !url.hash
      && callback.protocol === 'http:' && callback.hostname === '127.0.0.1' && callback.port
      && !callback.username && !callback.password && !callback.search && !callback.hash
      && /^\/oauth\/callback(?:\/[\w-]+)?$/.test(callback.pathname)
      && new Set(keys).size === keys.length
      && keys.every(key => ['callback_url', 'code_challenge', 'code_challenge_method'].includes(key))
      && url.searchParams.get('callback_url') === displayedCallback) {
      return url.href;
    }
  } catch { /* Leave unrecognized callback syntax to the terminal. */ }
  return undefined;
}

/** Plain host or HTTPS URL for the observed GitHub Cloud flow.
 * Enterprise Server/custom URLs remain available through the terminal.
 */
export function readCopilotDomain(input: string): string | undefined {
  const value = input.trim();
  if (!value) return '';
  const domain = /^(?:https:\/\/)?([a-z0-9][a-z0-9.-]*)\/?$/i.exec(value)?.[1]?.toLowerCase();
  if (domain === 'github.com' || (domain && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/.test(domain))) {
    return domain;
  }
  return undefined;
}

function readClaude(lines: string[]): AgentLoginPrompt | undefined {
  const start = lines.map(line => line.startsWith(CLAUDE_START)).lastIndexOf(true);
  if (start >= 0) {
    const current = lines.slice(start);
    const url = current[2] && claudeAuthorizationUrl(current[2]);
    if (current.length === 4 && CLAUDE_FALLBACK.test(current[1]) && url && CLAUDE_CODE.test(current[3])) {
      return { kind: 'claude', url };
    }
    if (current.length === 1 || (current.length === 2 && CLAUDE_FALLBACK.test(current[1]))) {
      return { kind: 'waiting' };
    }
  }
  return undefined;
}

function readAntigravity(lines: string[]): AgentLoginPrompt | undefined {
  const start = lines.lastIndexOf('Select login method:');
  const current = start >= 0 ? lines.slice(start) : [];
  if (current.length === 3 || (current.length === 4 && /^↑\/↓ Navigate · enter Select$/i.test(current[3]))) {
    const currentGoogle = /^(>?)[ ]*1\. Continue with Google$/.exec(current[1]);
    const currentSso = /^(>?)[ ]*2\. Use enterprise SSO$/.exec(current[2]);
    if (currentGoogle && currentSso && Boolean(currentGoogle[1]) !== Boolean(currentSso[1])) {
      return { kind: 'antigravity', selected: currentGoogle[1] ? 'google' : 'sso', variant: 'enterprise' };
    }

    const legacyGoogle = /^(>?)[ ]*1\. Google OAuth$/.exec(current[1]);
    const legacyCloud = /^(>?)[ ]*2\. Use a Google Cloud project$/.exec(current[2]);
    if (legacyGoogle && legacyCloud && Boolean(legacyGoogle[1]) !== Boolean(legacyCloud[1])) {
      return { kind: 'antigravity', selected: legacyGoogle[1] ? 'google' : 'cloud-project', variant: 'cloud-project' };
    }
  }
  return undefined;
}

function readGrok(lines: string[]): AgentLoginPrompt | undefined {
  const current = lines.slice(lines.lastIndexOf('Choose a sign-in method'));
  if (current.length === 4 && /^Select ↑\/↓ \| Continue Enter \| Cancel Esc$/.test(current[3])) {
    const cursor = /^(▸?)\s*Sign in with Cursor$/.exec(current[1]);
    const grok = /^(▸?)\s*Sign in with Grok$/.exec(current[2]);
    if (cursor && grok && Boolean(cursor[1]) !== Boolean(grok[1])) {
      return { kind: 'grok', selected: cursor[1] ? 'cursor' : 'grok' };
    }
  }
  return undefined;
}

function readPiCodex(lines: string[]): AgentLoginPrompt | undefined {
  const current = lines.slice(-3);
  const device = /^Open https:\/\/auth\.openai\.com\/codex\/device and enter code: ([A-Z0-9]{4,8}-[A-Z0-9]{4,8})$/.exec(current[1] ?? '');
  if (current[0] === 'Select OpenAI Codex login method: Device code login (headless)'
    && device && /^Waiting for authentication(?:…|\.\.\.)$/.test(current[2])) {
    return { kind: 'codex', url: CODEX_URL, code: device[1] };
  }
  return undefined;
}

function readAnthropic(lines: string[]): AgentLoginPrompt | undefined {
  const current = lines.slice(-5);
  if (current[0] === 'Select Anthropic login method: Copy code login (headless)'
    && current[1] === 'Open this URL to sign in:'
    && current[3] === 'Complete login in your browser, then copy the code Anthropic shows and paste it here.'
    && current[4] === 'Paste the code Anthropic shows after you sign in: (code#state):') {
    const url = claudeAuthorizationUrl(current[2]);
    if (url) return { kind: 'anthropic', url };
  }
  return undefined;
}

function readCopilot(lines: string[], allowPublicDevice: boolean): AgentLoginPrompt | undefined {
  if (lines[lines.length - 1] === 'GitHub Enterprise URL/domain (blank for github.com) (company.ghe.com):') {
    return { kind: 'github-copilot' };
  }

  // Pi’s Copilot OAuth client emits a device_code event, which the CLI prints
  // as the prompt below. Only guide the explicitly selected public GitHub flow.
  const [instruction, waiting] = lines.slice(-2);
  const device = /^Open https:\/\/github\.com\/login\/device and enter code: ([A-Z0-9]{4,8}-[A-Z0-9]{4,8})$/.exec(instruction ?? '');
  if (allowPublicDevice && device && waiting === 'Waiting for authentication...') {
    return { kind: 'github-device', url: GITHUB_DEVICE_URL, code: device[1] };
  }
  return undefined;
}

function readOpenRouter(lines: string[]): AgentLoginPrompt | undefined {
  const callbackMarker = /^Listening for OpenRouter OAuth callback on(?::? (http:\/\/[^\s]+)|:?)$/;
  const start = lines.map(line => callbackMarker.test(line)).lastIndexOf(true);
  if (start >= 0) {
    const current = lines.slice(start);
    const inlineCallback = callbackMarker.exec(current[0])?.[1];
    const callback = inlineCallback ?? current[1];
    const [instruction, candidate, ...completionLines] = current.slice(inlineCallback ? 1 : 2);
    const completion = completionLines.join(' ').replace(
      /^Complete sign-in in your browser\. If the browser is on another machine, paste the final redirect URL here\. /, '',
    );
    if (callback && instruction === 'Open this URL to sign in:'
      && /^Complete sign-in in your browser, or paste the authorization code \/ redirect URL here:\s*(?:\([^)]*\))?$/.test(completion)) {
      const url = openRouterAuthorizationUrl(candidate, callback);
      if (url) return { kind: 'openrouter', url };
    }
  }
  return undefined;
}

function readCodex(lines: string[]): AgentLoginPrompt | undefined {
  const start = lines.lastIndexOf(CODEX_START);
  if (start >= 0) {
    const current = lines.slice(start);
    const codeInstruction = /^2\. Enter this one-time code(?: \(expires in \d+ minutes?\))?$/;
    const warningText = current.slice(5).join(' ');
    if ((!warningText || CODEX_WARNING === warningText)
      && current[1] === CODEX_LINK_INSTRUCTION && current[2] === CODEX_URL
      && codeInstruction.test(current[3]) && /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/.test(current[4])) {
      return { kind: 'codex', url: CODEX_URL, code: current[4] };
    }
    if (current.length === 1 || (current.length === 2 && current[1] === CODEX_LINK_INSTRUCTION)) {
      return { kind: 'waiting' };
    }
  }
  return undefined;
}

function readPiPrompt(lines: string[], provider: string | undefined, allowPublicDevice: boolean): AgentLoginPrompt | undefined {
  switch (provider) {
    case 'openai-codex': return readPiCodex(lines);
    case 'anthropic': return readAnthropic(lines);
    case 'github-copilot': return readCopilot(lines, allowPublicDevice);
    case 'openrouter': return readOpenRouter(lines);
    default: return undefined;
  }
}

/** Recognize only observed provider prompts with their own expected URL.
 * Never promote a generic URL from terminal output to a sign-in action.
 */
export function readAgentLoginPrompt(provider: AgentConfig['type'], output: string, piProvider?: string, allowPublicDevice = false): AgentLoginPrompt {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length || lines.every(line => ENTRYPOINT_LINES.some(pattern => pattern.test(line)))) return { kind: 'waiting' };

  let match: AgentLoginPrompt | undefined;
  switch (provider) {
    case 'claude': match = readClaude(lines); break;
    case 'antigravity': match = readAntigravity(lines); break;
    case 'grok': match = readGrok(lines); break;
    case 'codex': match = readCodex(lines); break;
    case 'pi': match = readPiPrompt(lines, piProvider, allowPublicDevice); break;
  }
  return match ?? { kind: 'terminal' };
}
