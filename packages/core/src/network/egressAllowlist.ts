export * from '@propr/shared/dist/egressAllowlist.js';
import type { AgentType } from '../agents/types.js';

const COMMON_HOSTS = [
    'github.com',
    'api.github.com',
    'codeload.github.com',
    'uploads.github.com',
    'objects.githubusercontent.com',
    'raw.githubusercontent.com',
    // Git LFS objects (and the raw view of LFS-tracked files) are served from these.
    'media.githubusercontent.com',
    'github-cloud.githubusercontent.com',
    'registry.npmjs.org',
    'registry.yarnpkg.com',
    'pypi.org',
    'files.pythonhosted.org',
];

/** Provider API and sign-in hosts each agent needs for its own traffic. */
export const AGENT_EGRESS_BASE_HOSTS: Record<AgentType, readonly string[]> = {
    claude: ['api.anthropic.com', 'console.anthropic.com', 'platform.claude.com'],
    codex: ['api.openai.com', 'auth.openai.com', 'chatgpt.com'],
    antigravity: ['generativelanguage.googleapis.com', 'cloudcode-pa.googleapis.com', 'oauth2.googleapis.com'],
    opencode: ['opencode.ai', 'models.dev', 'api.anthropic.com', 'api.openai.com', 'openrouter.ai', 'generativelanguage.googleapis.com'],
    vibe: ['api.mistral.ai'],
    // The providers ProPR configures for Pi: Anthropic, OpenAI (API and
    // ChatGPT/Codex sign-in), OpenRouter, Gemini, and GitHub Copilot (whose
    // token exchange uses api.github.com from COMMON_HOSTS), with the hosts
    // their OAuth refreshes call. Pi's own pi.dev endpoints (update check,
    // install telemetry, model catalog, Radius) are deliberately absent; the
    // entrypoint also turns them off (PI_SKIP_VERSION_CHECK, PI_TELEMETRY=0,
    // PI_OFFLINE=1).
    dot: [],
    grok: ['cli-chat-proxy.grok.com', 'auth.x.ai', 'accounts.x.ai', 'api.x.ai'],
    pi: [
        'api.anthropic.com', 'platform.claude.com',
        'api.openai.com', 'auth.openai.com', 'chatgpt.com',
        'openrouter.ai',
        'generativelanguage.googleapis.com',
        'api.individual.githubcopilot.com',
    ],
};

/**
 * OpenCode talks to whichever provider its configured model names
 * (`<provider>/<model>`). Each provider ProPR knows is listed with its API and
 * sign-in hosts; a restricted OpenCode run allows the hosts of its model's
 * provider. These providers are covered: OpenCode Zen and Go (`opencode`),
 * Anthropic, OpenAI, OpenRouter, Google (Gemini API), Mistral, Groq,
 * DeepSeek, xAI and GitHub Copilot. Another provider (or a custom `baseURL`
 * in opencode.json) needs its host in the network allowlist in Settings.
 */
export const OPENCODE_PROVIDER_EGRESS_HOSTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
    opencode: ['opencode.ai'],
    anthropic: ['api.anthropic.com', 'console.anthropic.com'],
    openai: ['api.openai.com', 'auth.openai.com', 'chatgpt.com'],
    openrouter: ['openrouter.ai'],
    google: ['generativelanguage.googleapis.com'],
    mistral: ['api.mistral.ai'],
    groq: ['api.groq.com'],
    deepseek: ['api.deepseek.com'],
    xai: ['api.x.ai'],
    'github-copilot': ['api.githubcopilot.com', 'api.individual.githubcopilot.com'],
});

/** The model an agent command line selects (`--model <id>` or `--model=<id>`), if any. */
export function agentCommandModel(args: readonly string[]): string | undefined {
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--model') return args[index + 1] || undefined;
        if (arg.startsWith('--model=')) return arg.slice('--model='.length) || undefined;
    }
    return undefined;
}

/**
 * Provider hosts a run needs beyond the agent's base list, derived from its
 * configured model: for OpenCode, the hosts of the model's provider (see
 * {@link OPENCODE_PROVIDER_EGRESS_HOSTS}). Every other agent has one provider,
 * already in its base list.
 */
export function agentModelEgressHosts(agentType: AgentType, model?: string): readonly string[] {
    if (agentType !== 'opencode' || !model) return [];
    const provider = model.slice(0, model.indexOf('/')).trim().toLowerCase();
    return provider ? OPENCODE_PROVIDER_EGRESS_HOSTS[provider] ?? [] : [];
}

/**
 * Whether each agent CLI is known to send its provider API traffic through
 * `HTTPS_PROXY`. An agent marked unsupported runs with open networking (and a
 * timeline warning) instead of failing every request, unless the instance
 * enforces restricted mode, in which case its run is refused.
 */
export const AGENT_EGRESS_PROXY_SUPPORT: Record<AgentType, { supported: boolean; note: string }> = {
    claude: { supported: true, note: 'Claude Code honours HTTPS_PROXY and HTTP_PROXY for API traffic.' },
    codex: { supported: true, note: 'Codex CLI honours HTTPS_PROXY and HTTP_PROXY for API traffic.' },
    opencode: { supported: true, note: 'OpenCode runs on Bun, whose HTTP client honours HTTPS_PROXY and HTTP_PROXY.' },
    vibe: { supported: true, note: 'Vibe uses httpx, which honours HTTPS_PROXY and HTTP_PROXY.' },
    dot: { supported: false, note: 'Dot uses an external worker, not a local agent network.' },
    grok: { supported: true, note: 'Grok Build uses HTTPS for account and model requests.' },
    pi: { supported: true, note: "Pi sends provider traffic through undici's EnvHttpProxyAgent, which honours HTTPS_PROXY and HTTP_PROXY." },
    antigravity: {
        supported: false,
        note: 'Antigravity CLI has not been verified to send its Google sign-in and API traffic through HTTPS_PROXY.',
    },
};

/**
 * Variables a restricted container gets so an agent's non-essential traffic
 * (telemetry, error reporting, update checks) is not attempted at all: those
 * hosts are not in the base list, so every attempt would be a denial that
 * flags the run as needing attention for nothing. A value the caller set
 * explicitly is kept.
 */
export const AGENT_EGRESS_RESTRICTED_ENV: Partial<Record<AgentType, ReadonlyArray<readonly [string, string]>>> = {
    claude: [['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1']],
};

/** The hosts a restricted run of `agentType` always reaches, plus its configured model's provider hosts (OpenCode). */
export function baseEgressAllowlist(agentType: AgentType, model?: string): string[] {
    return [...new Set([...COMMON_HOSTS, ...AGENT_EGRESS_BASE_HOSTS[agentType], ...agentModelEgressHosts(agentType, model)])];
}
