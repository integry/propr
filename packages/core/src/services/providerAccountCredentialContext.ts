import { lstatSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { currentOpenCodeModel, OPENCODE_MODELS, isManagedAgentConfigPath } from '@propr/shared';
import type { AgentConfig } from '../agents/types.js';
import { readRegularFileInside, lstatInside } from '../agents/credentials/credentialStoreReads.js';
import { openCodeLoginSource } from '../agents/credentials/broker.js';
import { managedOpenCodeProviderCredentialContext, openCodeEntrySecret } from '../agents/credentials/openCodeLoginDatabase.js';
import { parseDotenv } from '../agents/credentials/dotenv.js';
import { hasGrokSubscription } from '../agents/credentials/pastedCredentials.js';
import { DEFAULT_CONFIG_PATHS, inferOpenCodeDataPath, resolveConfigPath, resolveAgentLaunchConfigPath, resolveAgentTankCredentialPath, resolveVibeExecutionConfigPath } from '../config/agentConfigPaths.js';
import { getMistralApiKeyFromSettings } from '../agents/impl/utils/vibeAgentHelpers.js';
import { piAuthProvider } from '../agents/impl/utils/piAuthCheck.js';
import { toOpenCodeExternalModelId } from '../agents/impl/openCodeModelIds.js';
import { parseJsonc } from '../utils/jsonUtils.js';
import { usageCredentialIdentity } from './accountUsageCredentialIdentity.js';
import { AGENT_TANK_LOGIN_FILES } from './agentTankBundledConfig.js';
import { toAgentTankAgent } from './agentTankTypes.js';
import { createProviderAccountFingerprint, type ProviderAccountFingerprint } from './providerAccountFingerprint.js';

export interface ProviderAccountCredentialContext {
    /** Binding proof for a native group; not a public field or credential. */
    scope: string;
    /** Deduplication proof independent of alias and credential path. */
    accountKey: string;
    mayUseTankQuota: boolean;
    /** Exact bundled-probe identity, separately hashed for safe comparisons. */
    tankIdentity?: string;
}
type RecordValue = Record<string, unknown>;
type Evidence = { provider: string; digest: string; configuration?: string; tankIdentity?: string };
type Dependencies = {
    env?: NodeJS.ProcessEnv;
    settings?: () => Promise<RecordValue>;
    tank?: (agent: AgentConfig, root: string) => Promise<{ scope: string }>;
};
const MAX_FILE = 1024 * 1024;
const record = (value: unknown): RecordValue | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** Canonicalize aliases sharing a store. A dangling symlink or other unsafe path is not a missing credential. */
function rootPath(root: string): string | undefined {
    try {
        const canonical = realpathSync.native(path.resolve(root));
        if (!lstatSync(canonical).isDirectory()) throw new Error('Credential root is not a directory');
        return canonical;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try { lstatSync(root); } catch (missing) {
            if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw missing;
        }
        throw new Error('Credential directory cannot be verified');
    }
}
function file(root: string | undefined, name: string): Buffer | undefined {
    if (!root) return undefined;
    const stat = lstatInside(root, name);
    if (!stat) return undefined;
    if (stat === 'symlink' || !stat.isFile()) throw new Error('Credential entry cannot be verified');
    const read = readRegularFileInside(root, name, MAX_FILE);
    if (!read || read === 'oversized') throw new Error('Credential entry is unavailable or too large');
    return read.content;
}
function json(root: string | undefined, name: string): RecordValue {
    const input = file(root, name);
    if (!input) return {};
    const parsed = record(parseJsonc(input.toString('utf8')));
    if (!parsed) throw new Error('Credential configuration cannot be verified');
    return parsed;
}
function toml(root: string | undefined, name: string): RecordValue {
    const input = file(root, name);
    return input ? parseToml(input.toString('utf8')) as RecordValue : {};
}
function configured(value: unknown): boolean {
    if (Array.isArray(value)) return value.length > 0;
    const obj = record(value);
    return obj ? Object.keys(obj).length > 0 : Boolean(value);
}
function pickUnique(values: (string | undefined)[]): string | undefined {
    const present = [...new Set(values.filter((value): value is string => !!value))];
    if (present.length > 1) throw new Error('Multiple credential sources make this route ambiguous');
    return present[0];
}

function vibeUsesMistral(config: RecordValue): boolean {
    const providers = Array.isArray(config.providers) ? config.providers : Object.entries(record(config.providers) ?? {}).map(([name, value]) => ({ name, ...record(value) }));
    for (const value of providers) {
        const p = record(value);
        if (!p || p.name !== 'mistral' || (p.api_base !== undefined && !['https://api.mistral.ai/v1', 'https://api.mistral.ai/v1/'].includes(String(p.api_base)))
            || (p.api_key_env_var !== undefined && p.api_key_env_var !== 'MISTRAL_API_KEY') || configured(p.api_key)) return false;
    }
    const models = Array.isArray(config.models) ? config.models : Object.values(record(config.models) ?? {});
    if (models.some(value => { const m = record(value); return !m || (m.provider !== undefined && m.provider !== 'mistral'); })) return false;
    return true;
}

/** Vibe headless tasks explicitly use Mistral API-key auth (OIDC disabled). Global key and global path win. */
async function vibeEvidence(agent: AgentConfig, env: NodeJS.ProcessEnv, settings: () => Promise<RecordValue>, fingerprint: ProviderAccountFingerprint): Promise<Evidence | undefined> {
    let source: string | undefined;
    try { source = resolveVibeExecutionConfigPath(agent, env); } catch { /* key-only Vibe runs have no mount */ }
    const root = source ? rootPath(source) : undefined;
    const config = toml(root, 'config.toml');
    if (!vibeUsesMistral(config)) return undefined;
    const settingsKey = text(env.MISTRAL_API_KEY) ?? text(agent.envVars?.MISTRAL_API_KEY) ?? getMistralApiKeyFromSettings(await settings());
    const stored = settingsKey ? undefined : file(root, '.env');
    const key = settingsKey ?? text(stored && parseDotenv(stored.toString('utf8')).get('MISTRAL_API_KEY'));
    if (!key) return undefined;
    return { provider: 'mistral', digest: fingerprint('credential', key), configuration: fingerprint('configuration', JSON.stringify([config.providers, config.models])) };
}

/** Pi's model names encode the selected provider. Other entries in a multi-provider auth store are not evidence for it. */
function piEvidence(agent: AgentConfig, model: string, env: NodeJS.ProcessEnv, fingerprint: ProviderAccountFingerprint): Evidence | undefined {
    const root = rootPath(resolveConfigPath(agent.configPath || DEFAULT_CONFIG_PATHS.pi, env));
    const provider = piAuthProvider(model);
    const custom = json(root, 'models.json'), settings = json(root, 'settings.json');
    if (configured(custom.providers) || configured(settings.packages) || configured(settings.extensions)) return undefined;
    const entry = record(json(root, 'auth.json')[provider]);
    const secret = entry?.type === 'api_key' ? text(entry.key) : entry?.type === 'oauth' ? text(entry.refresh) ?? text(entry.access) : undefined;
    if (!secret) return undefined;
    return { provider, digest: fingerprint('credential', secret), configuration: selectedAccount(entry, fingerprint) };
}

const opencodeConfigFiles = ['opencode.json', 'opencode.jsonc', 'config.json'] as const;
function assertNoOpenCodePluginDirectories(root: string | undefined) {
    if (!root) return;
    for (const directory of ['plugin', 'plugins']) {
        const stat = lstatInside(root, directory);
        if (stat && (stat === 'symlink' || !stat.isDirectory() || readdirSync(path.join(root, directory)).length)) throw new Error('Custom OpenCode plugin credentials cannot be verified');
    }
}
function openCodeConfigDigest(root: string | undefined, provider: string, fingerprint: ProviderAccountFingerprint): string | undefined {
    assertNoOpenCodePluginDirectories(root);
    const keys: (string | undefined)[] = [];
    for (const name of opencodeConfigFiles) {
        const config = json(root, name);
        if (configured(config.plugin) || configured(config.plugins)) throw new Error('Custom OpenCode plugin credentials cannot be verified');
        const selected = record(record(config.provider)?.[provider]);
        if (!selected) continue;
        const options = record(selected.options) ?? {};
        if (configured(selected.npm) || configured(selected.models) || Object.keys(options).some(key => key !== 'apiKey')) throw new Error('Custom OpenCode provider routing cannot be verified');
        if (options.apiKey !== undefined && !text(options.apiKey)) throw new Error('OpenCode provider key is not a literal value');
        const key = text(options.apiKey);
        if (key && /\{[^}]+\}|^!/.test(key)) throw new Error('Dynamic OpenCode credential cannot be verified');
        keys.push(key && fingerprint('credential', key));
    }
    return pickUnique(keys);
}

type OpenCodeCredential = { digest: string; configuration?: string };
function openCodeLegacyDigest(root: string | undefined, prefix: '' | 'xdg-data/opencode/', provider: string, fingerprint: ProviderAccountFingerprint): OpenCodeCredential | undefined {
    if (!root) return undefined;
    const entry = json(root, prefix + 'auth.json')[provider];
    // Legacy execution stages both auth.json and account.json. An account-only
    // store is not an anonymous free login; with a verified credential, also
    // fence changes in the bounded account metadata (never expose its bytes).
    const account = file(root, prefix + 'account.json');
    const metadata = account?.length ? record(parseJsonc(account.toString('utf8'))) : undefined;
    if (account?.length && !metadata) throw new Error('OpenCode account metadata cannot be verified');
    const populated = configured(metadata);
    if (entry === undefined) {
        if (populated) throw new Error('OpenCode account metadata has no verified selected credential');
        return undefined;
    }
    const secret = openCodeEntrySecret(entry);
    if (!secret) throw new Error('OpenCode login cannot be verified');
    const selected = selectedAccount(record(entry), fingerprint);
    return { digest: fingerprint('credential', secret), configuration: populated && account ? fingerprint('configuration', JSON.stringify([selected, fingerprint('legacy-account', account)])) : selected };
}

function openCodeStoreDigest(root: string | undefined, prefix: '' | 'xdg-data/opencode/', provider: string, fingerprint: ProviderAccountFingerprint): OpenCodeCredential | null | undefined {
    if (!root) return null;
    const source = openCodeLoginSource(root, prefix);
    if (source === 'legacy') return openCodeLegacyDigest(root, prefix, provider, fingerprint) ?? null;
    if (source === 'unmanaged-database' || source === 'oversized') throw new Error('OpenCode database cannot be verified');
    if (prefix) throw new Error('OpenCode configuration-tree databases are not staged as logins');
    const digest = managedOpenCodeProviderCredentialContext(source.content, provider, fingerprint);
    if (digest === undefined) throw new Error('OpenCode provider login cannot be verified');
    return digest;
}

function openCodeEvidence(agent: AgentConfig, model: string, env: NodeJS.ProcessEnv, fingerprint: ProviderAccountFingerprint): Evidence | undefined {
    const configPath = resolveAgentLaunchConfigPath(agent, undefined, env), config = rootPath(configPath);
    const resolved = currentOpenCodeModel(model), cli = toOpenCodeExternalModelId(resolved);
    const provider = cli.split('/')[0];
    if (!provider || provider === cli) return undefined;
    const configuredRoot = !isManagedAgentConfigPath(agent.configPath) && env.HOST_OPENCODE_DATA_DIR;
    const dataPath = configuredRoot || inferOpenCodeDataPath(configPath);
    const data = dataPath ? rootPath(dataPath) : undefined;
    // The broker treats a managed database as authoritative; never consult stale auth.json beside it.
    const source = data && openCodeLoginSource(data);
    const primary = openCodeStoreDigest(data, '', provider, fingerprint);
    const fallback = source && source !== 'legacy' ? undefined : openCodeStoreDigest(config, 'xdg-data/opencode/', provider, fingerprint);
    const digest = pickUnique([primary?.digest, fallback?.digest, openCodeConfigDigest(config, provider, fingerprint)]);
    const configuration = pickUnique([primary?.configuration, fallback?.configuration]);
    if (digest) return { provider, digest, configuration };
    const free = provider === 'opencode' && OPENCODE_MODELS.some(item => item.id === resolved && (item.id.endsWith('-free') || item.id === 'opencode-big-pickle'));
    return free ? { provider, digest: fingerprint('free-context', 'shared-opencode-free-login-context') } : undefined;
}

function selectedAccount(value: RecordValue | undefined, fingerprint: ProviderAccountFingerprint): string | undefined {
    const ids = [text(value?.account_id), text(value?.accountId), text(value?.workspace_id), text(value?.workspaceId)].filter(Boolean);
    return ids.length ? fingerprint('configuration', JSON.stringify(ids)) : undefined;
}
type KnownLogin = { secret: string; apiKeyOnly: boolean; configuration?: string };
const firstSecret = (data: RecordValue | undefined, fields: string[]) => fields.map(k => text(data?.[k])).find(Boolean);
function codexLogin(content: Buffer, fingerprint: ProviderAccountFingerprint): KnownLogin | undefined {
    const data = record(JSON.parse(content.toString('utf8'))), tokens = record(data?.tokens);
    const oauth = firstSecret(tokens, ['refresh_token', 'access_token']), api = text(data?.OPENAI_API_KEY);
    const configuration = selectedAccount(tokens, fingerprint);
    if (data?.auth_mode === 'apikey') return api ? { secret: api, apiKeyOnly: true } : undefined;
    if (data?.auth_mode === 'chatgpt') return oauth ? { secret: oauth, apiKeyOnly: false, configuration } : undefined;
    if (data?.auth_mode !== undefined || api && oauth) return undefined;
    return api ? { secret: api, apiKeyOnly: true } : oauth ? { secret: oauth, apiKeyOnly: false, configuration } : undefined;
}
function grokLogin(content: Buffer) {
    if (!hasGrokSubscription(content)) return undefined;
    const data = record(JSON.parse(content.toString('utf8'))) ?? {};
    const cursor = text(record(data['cursor::session'])?.key);
    const sessions = Object.entries(data).flatMap(([issuer, entry]) => {
        const row = record(entry);
        return issuer.startsWith('https://auth.x.ai::') && text(row?.user_id) ? [text(row?.key)] : [];
    });
    const secret = pickUnique([cursor, ...sessions]);
    return secret ? { secret, apiKeyOnly: false } : undefined;
}
function antigravityLogin(content: Buffer) {
    const raw = content.toString('utf8').trim();
    if (!raw) return undefined;
    const secret = raw.startsWith('{') ? firstSecret(record(JSON.parse(raw)), ['refresh_token', 'access_token']) : raw;
    return secret ? { secret, apiKeyOnly: false } : undefined;
}
function knownLogin(agent: AgentConfig, content: Buffer, fingerprint: ProviderAccountFingerprint): KnownLogin | undefined {
    switch (agent.type) {
        case 'claude': { const secret = firstSecret(record(record(JSON.parse(content.toString()))?.claudeAiOauth), ['refreshToken', 'accessToken']); return secret ? { secret, apiKeyOnly: false } : undefined; }
        case 'codex': return codexLogin(content, fingerprint);
        case 'antigravity': return antigravityLogin(content);
        case 'grok': return grokLogin(content);
        default: return undefined;
    }
}
function claudeSettingsKey(root: string | undefined) {
    const vars = record(json(root, 'settings.json').env) ?? {};
    if (Object.keys(vars).some(key => key !== 'ANTHROPIC_API_KEY' && key !== 'CLAUDE_CODE_OAUTH_TOKEN')) throw new Error('Configured Claude login overrides are ambiguous');
    return pickUnique([text(vars.ANTHROPIC_API_KEY), text(vars.CLAUDE_CODE_OAUTH_TOKEN)]);
}
function standardProviderConfig(agent: AgentConfig, root: string | undefined) {
    if (agent.type === 'codex') {
        const config = toml(root, 'config.toml');
        return !configured(config.model_providers) && (config.model_provider === undefined || config.model_provider === 'openai') && !configured(config.openai_base_url);
    }
    if (agent.type === 'grok') {
        const config = toml(root, 'config.toml');
        return !configured(config.api_key) && !configured(config.base_url) && !configured(config.provider);
    }
    if (agent.type === 'antigravity') {
        const config = json(root, 'antigravity-cli/settings.json');
        return !Object.keys(config).some(key => /credential|auth|token|key|provider|endpoint|base.?url|proxy|^env$/i.test(key) && configured(config[key]));
    }
    return true;
}
function knownRoot(agent: AgentConfig, env: NodeJS.ProcessEnv, allowUnavailable: boolean) {
    try { return resolveAgentTankCredentialPath(agent.type, agent.configPath || DEFAULT_CONFIG_PATHS[agent.type], env); }
    catch (error) { if (!allowUnavailable) throw error; return undefined; }
}

async function knownEvidence(agent: AgentConfig, env: NodeJS.ProcessEnv, tank: NonNullable<Dependencies['tank']>, fingerprint: ProviderAccountFingerprint): Promise<Evidence | undefined> {
    const grokKey = agent.type === 'grok' ? text(env.XAI_API_KEY) : undefined;
    const root = knownRoot(agent, env, !!grokKey);
    const canonical = root ? rootPath(root) : undefined;
    if (!standardProviderConfig(agent, canonical)) return undefined;
    if (grokKey && !hasGrokSubscription(file(canonical, 'auth.json'))) return { provider: 'grok', digest: fingerprint('credential', grokKey) };
    const settingsKey = agent.type === 'claude' ? claudeSettingsKey(canonical) : undefined;
    if (settingsKey) return { provider: 'claude', digest: fingerprint('credential', settingsKey) };
    const filename = AGENT_TANK_LOGIN_FILES[toAgentTankAgent(agent.type)];
    if (!filename || !canonical || !root) return undefined;
    const input = file(canonical, filename), login = input && knownLogin(agent, input, fingerprint);
    if (!input || !login) return undefined;
    const snapshot = login.apiKeyOnly ? undefined : await tank(agent, root).catch(() => undefined);
    // Re-read exactly the bounded store: a new login during the proof cannot inherit its quota.
    const after = file(canonical, filename);
    if (!after || !after.equals(input)) return undefined;
    return { provider: agent.type, digest: fingerprint('credential', login.secret), configuration: login.configuration, ...(snapshot ? { tankIdentity: fingerprint('tank-proof', snapshot.scope) } : {}) };
}

async function defaultSettings(): Promise<RecordValue> {
    const { loadSettings } = await import('../config/configManager.js');
    return loadSettings() as Promise<RecordValue>;
}

/** Resolve local, bounded runtime credential evidence; never contact a provider or return credential material.
 * Unknown/ambiguous identity refuses grouping (the direct agent remains usable). Unknown quota alone does not. */
export async function providerAccountCredentialContext(agent: AgentConfig, model: string, deps: Dependencies = {}): Promise<ProviderAccountCredentialContext | undefined> {
    try {
        // Arbitrary injected variables can replace provider, endpoint, executable or login home.
        if (Object.keys(agent.envVars ?? {}).length) return undefined;
        const env = deps.env ?? process.env;
        const fingerprint = createProviderAccountFingerprint(env);
        if (!fingerprint) return undefined;
        const evidence = agent.type === 'vibe' ? await vibeEvidence(agent, env, deps.settings ?? defaultSettings, fingerprint) :
            agent.type === 'pi' ? piEvidence(agent, model, env, fingerprint) :
                agent.type === 'opencode' ? openCodeEvidence(agent, model, env, fingerprint) :
                    await knownEvidence(agent, env, deps.tank ?? usageCredentialIdentity, fingerprint);
        if (!evidence) return undefined;
        const accountKey = fingerprint('account-key', JSON.stringify([evidence.provider, evidence.digest]));
        const scope = fingerprint('binding', JSON.stringify([agent.type, accountKey, evidence.configuration ?? null]));
        return { scope, accountKey, mayUseTankQuota: !!evidence.tankIdentity, ...(evidence.tankIdentity ? { tankIdentity: evidence.tankIdentity } : {}) };
    } catch { return undefined; }
}
