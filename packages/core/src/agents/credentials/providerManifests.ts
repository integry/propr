import type { AgentType } from '../types.js';

/**
 * What each provider CLI needs from its host credential store, and which of
 * those files it may refresh during a run.
 *
 * The credential broker copies only these entries into a per-run directory
 * (or hands them to a remote runtime as a file list) instead of exposing the
 * whole host directory. After the run only `refresh` files are written back
 * to the canonical store; anything else the CLI writes (sessions, logs,
 * caches, edited settings) stays in the disposable copy.
 */

/** `config`: the provider's config/auth directory. `data`: a separate data directory (OpenCode's XDG data). */
export type CredentialStoreKind = 'config' | 'data';

export interface CredentialManifestEntry {
    /** POSIX path relative to the store root. */
    path: string;
    type: 'file' | 'directory';
    /** The CLI rewrites this file when it refreshes a token; it is written back after the run. Implies `login`. */
    refresh?: boolean;
    /**
     * The file holds a stored login. It is not materialised when the run
     * authenticates with an API key, whether or not the CLI may refresh it.
     */
    login?: boolean;
    /** A file larger than this is left out of the run (skipped as `oversized`) instead of failing the store's copy. */
    maxBytes?: number;
}

/** A dotenv-style file whose listed variables are supplied to the run as secrets instead of as a file. */
export interface CredentialSecretEnvSource {
    path: string;
    variables: readonly string[];
}

export interface ProviderCredentialManifest {
    provider: AgentType;
    store: CredentialStoreKind;
    entries: readonly CredentialManifestEntry[];
    secretEnvFiles?: readonly CredentialSecretEnvSource[];
    /**
     * Variables that authenticate the provider without any file. When the run
     * already defines one, the login files (`login` or `refresh` entries) are
     * not materialised: an API-key run never sees the stored login.
     */
    apiKeyEnv?: readonly string[];
}

/** The returned-file bound (MAX_RETURNED_CREDENTIAL_BYTES in broker.ts): a compacted login database is far below it. */
export const OPENCODE_LOGIN_DATABASE_MAX_BYTES = 1024 * 1024;

const file = (path: string, refresh = false): CredentialManifestEntry => ({ path, type: 'file', ...(refresh ? { refresh } : {}) });
const loginFile = (path: string): CredentialManifestEntry => ({ path, type: 'file', login: true });
const directory = (path: string): CredentialManifestEntry => ({ path, type: 'directory' });

const MANIFESTS: readonly ProviderCredentialManifest[] = Object.freeze([
    {
        provider: 'claude', store: 'config',
        entries: [
            file('.credentials.json', true),
            file('settings.json'),
            file('CLAUDE.md'),
            directory('agents'),
            directory('commands'),
            directory('skills'),
            directory('output-styles'),
        ],
        apiKeyEnv: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
    },
    {
        provider: 'codex', store: 'config',
        entries: [
            file('auth.json', true),
            file('config.toml'),
            file('AGENTS.md'),
            directory('prompts'),
            directory('rules'),
            directory('skills'),
        ],
        apiKeyEnv: ['CODEX_API_KEY'],
    },
    {
        // Task runs mount the store as a source the entrypoint copies into a
        // disposable HOME; these are exactly the files it copies and syncs back.
        provider: 'antigravity', store: 'config',
        entries: [
            file('antigravity-cli/antigravity-oauth-token', true),
            file('antigravity-cli/settings.json'),
        ],
    },
    {
        provider: 'grok', store: 'config',
        entries: [file('auth.json', true), file('config.toml')],
        apiKeyEnv: ['XAI_API_KEY'],
    },
    {
        provider: 'pi', store: 'config',
        entries: [
            file('auth.json', true),
            ...['settings.json', 'models.json', 'AGENTS.md', 'SYSTEM.md', 'APPEND_SYSTEM.md'].map(name => file(name)),
        ],
    },
    {
        provider: 'opencode', store: 'config',
        entries: [
            file('opencode.json'),
            file('opencode.jsonc'),
            file('config.json'),
            file('tui.json'),
            file('AGENTS.md'),
            // Documented fallback without a separate data mount: logins copied
            // under the config tree (agent XDG_DATA_HOME=<config>/xdg-data).
            file('xdg-data/opencode/auth.json', true),
            file('xdg-data/opencode/account.json', true),
            ...['agent', 'agents', 'command', 'commands', 'mode', 'modes', 'plugin', 'plugins', 'tool', 'tools', 'skill', 'skills', 'themes']
                .map(directory),
        ],
    },
    {
        // OpenCode keeps provider logins in its data directory: 1.x in auth.json, 2.x as rows of
        // opencode.db (a remote login returns it compacted to the credential store; see
        // scripts/opencode-credentials.py `compact`). The entrypoint seeds a run from either.
        provider: 'opencode', store: 'data',
        // A user's own OpenCode 2 database also holds sessions and can be large: past the returned-file
        // bound it is left out of runs, as before this entry existed, rather than failing them.
        entries: [file('auth.json', true), file('account.json', true), { ...file('opencode.db', true), maxBytes: OPENCODE_LOGIN_DATABASE_MAX_BYTES }],
    },
    {
        // Mounted read-only: Vibe never refreshes through ProPR. Its `.env`
        // API-key fallback is supplied as a secret variable, not as a file.
        provider: 'vibe', store: 'config',
        entries: [
            file('config.toml'),
            file('settings.json'),
            loginFile('credentials.json'),
            directory('agents'),
            directory('prompts'),
        ],
        secretEnvFiles: [{ path: '.env', variables: ['MISTRAL_API_KEY'] }],
        apiKeyEnv: ['MISTRAL_API_KEY'],
    },
]);

export function providerCredentialManifest(provider: AgentType, store: CredentialStoreKind): ProviderCredentialManifest | undefined {
    return MANIFESTS.find(manifest => manifest.provider === provider && manifest.store === store);
}

export function providerCredentialManifests(): readonly ProviderCredentialManifest[] {
    return MANIFESTS;
}

/** Whether an API-key run must not receive this entry. */
export function isLoginCredentialEntry(entry: CredentialManifestEntry): boolean {
    return entry.type === 'file' && (entry.refresh === true || entry.login === true);
}

/** Files the provider may refresh, i.e. what a runtime must return after the run. */
export function refreshableCredentialPaths(manifest: ProviderCredentialManifest): string[] {
    return manifest.entries.filter(entry => entry.type === 'file' && entry.refresh).map(entry => entry.path);
}
