import { AGENT_TYPES, ALL_MODELS, ANTIGRAVITY_RETAINED_MODELS, CLAUDE_RETAINED_MODELS, currentVibeModel, type AgentType } from './modelDefinitions.js';
import { bundledModelCatalog, type CatalogModel, type ModelCatalog, type ModelCatalogManifest } from './modelCatalogFeed.js';
import { ANTIGRAVITY_COMPATIBILITY_ALIASES, ANTIGRAVITY_COMPATIBILITY_ROUTES } from './antigravityCompatibility.js';
import { OPENCODE_RETIRED_MODEL_ROUTES, OPENCODE_RETIRED_MODEL_ALIASES } from './openCodeCompatibility.js';
import { PI_RETIRED_MODEL_ROUTES, PI_RETIRED_MODEL_ALIASES } from './piCompatibility.js';
import { claudeModelRetirement } from './claudeCompatibility.js';

export const CATALOG_BYTE_LIMIT = 1024 * 1024;
export const isCatalogRevision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exact = (obj: Record<string, unknown>, keys: readonly string[]) => Object.keys(obj).every(k => keys.includes(k));
function invalid(): never { throw new Error('Unsupported or invalid model catalog'); }
const safeId = (v: unknown): v is string => typeof v === 'string' && v.length <= 160 && /^[a-z0-9][a-z0-9._:/-]*$/.test(v)
    && v.split(/[/:]/).every(part => !!part && !part.startsWith('.') && !part.startsWith('-')) && !v.includes('..') && !(v in Object.prototype);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 120 && /^[\p{L}\p{N} ()+.,_:/-]+$/u.test(v);
const keys = ['id','name','shortName','shortAlias','githubLabel','contextWindow','maxTokens','openRouterId','minAgentVersion','cliEffort','lifecycle'];
const providers: Record<AgentType, RegExp> = { claude: /^claude-[a-z0-9][a-z0-9._-]*$/, codex: /^(?:gpt-[a-z0-9]|o[1-9]|codex-[a-z0-9])[a-z0-9._-]*$/, antigravity: /^antigravity-[a-z0-9][a-z0-9._-]*$/, opencode: /^opencode-[a-z0-9][a-z0-9._/-]*$/, vibe: /^(?:mistral|devstral|zai-|vibe-)[a-z0-9._-]*$/, pi: /^pi-[a-z0-9-]+\//, grok: /^grok-[a-z0-9][a-z0-9._-]*$/, dot: /^dot-/ };
const reserved = [...ALL_MODELS, ...ANTIGRAVITY_RETAINED_MODELS, ...CLAUDE_RETAINED_MODELS];
const reservedAliases = new Set(['default', 'auto', 'latest', 'opus','sonnet','haiku','fable','claude-opus','claude-sonnet','claude-haiku','claude-fable']);
export function parseCatalogManifest(input: unknown): ModelCatalogManifest {
    if (!plain(input) || !exact(input, ['schemaVersion','revision','changedAt']) || input.schemaVersion !== 1 || !isCatalogRevision(input.revision)
        || typeof input.changedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(input.changedAt)
        || !Number.isFinite(Date.parse(input.changedAt))) invalid();
    return { schemaVersion: 1, revision: input.revision, changedAt: input.changedAt };
}
function parseRow(type: AgentType, input: unknown): CatalogModel {
    if (!plain(input) || !exact(input, keys) || !safeId(input.id) || !providers[type].test(input.id)
        || !text(input.name) || !text(input.shortName) || !safeId(input.shortAlias) || !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(input.shortAlias)
        || (input.githubLabel !== `llm-${type}-${input.shortAlias}` && !reserved.some(m => m.id === input.id && m.githubLabel === input.githubLabel)) || (input.lifecycle !== 'active' && input.lifecycle !== 'legacy')
        || typeof input.contextWindow !== 'string' || (type !== 'dot' && !/^\d{1,8}(?:\.\d{1,3})?[KMB]?$/i.test(input.contextWindow))
        || typeof input.maxTokens !== 'number' || !Number.isSafeInteger(input.maxTokens) || input.maxTokens < (type === 'dot' ? 0 : 1) || input.maxTokens > 1e9
        || (!safeId(input.openRouterId) && !(type === 'dot' && input.openRouterId === ''))
        || (input.minAgentVersion !== undefined && (typeof input.minAgentVersion !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(input.minAgentVersion)))
        || (input.cliEffort !== undefined && (type !== 'antigravity' || typeof input.cliEffort !== 'boolean'))) invalid();
    const id = input.id;
    const qualified = `${type}-${input.shortAlias}`;
    const retired = [ANTIGRAVITY_COMPATIBILITY_ALIASES, ANTIGRAVITY_COMPATIBILITY_ROUTES, OPENCODE_RETIRED_MODEL_ROUTES, OPENCODE_RETIRED_MODEL_ALIASES, PI_RETIRED_MODEL_ROUTES, PI_RETIRED_MODEL_ALIASES];
    if (!ALL_MODELS.some(m => m.id === input.id) && (retired.some(map => Object.hasOwn(map,id) || Object.hasOwn(map,qualified))
        || currentVibeModel(input.id) !== input.id || currentVibeModel(qualified) !== qualified || claudeModelRetirement(input.id)
        || CLAUDE_RETAINED_MODELS.some(m => m.id === input.id || m.githubLabel === input.githubLabel))) invalid();
    const identity = reserved.find(m => m.id === input.id);
    // A feed is metadata, not a way to redefine saved selection identities.
    if (identity && (identity.githubLabel !== input.githubLabel || identity.shortAlias !== input.shortAlias)) invalid();
    if (reserved.some(m => m.githubLabel === input.githubLabel && m.id !== input.id)) invalid();
    if (!identity && (reservedAliases.has(input.shortAlias) || reserved.some(m => m.id === input.shortAlias || m.shortAlias === input.id
        || m.githubLabel.slice(4) === id || (m.githubLabel.startsWith(`llm-${type}-`) && m.shortAlias === input.shortAlias)))) invalid();
    return input as unknown as CatalogModel;
}
export function parseModelCatalog(input: unknown): ModelCatalog {
    if (!plain(input) || !exact(input,['schemaVersion','agents']) || input.schemaVersion !== 1 || !plain(input.agents) || !exact(input.agents,AGENT_TYPES)) invalid();
    const agents = {} as ModelCatalog['agents'];
    const ids = new Set<string>();
    const labels = new Set<string>();
    const qualifiedOwners = new Map<string, string>();
    for (const type of AGENT_TYPES) {
        const rows = input.agents[type];
        if (!Array.isArray(rows) || !rows.length || rows.length > 512) invalid();
        agents[type] = rows.map(row => {
            const m = parseRow(type, row);
            if (ids.has(m.id) || labels.has(m.githubLabel)) invalid();
            // Routing also accepts qualified aliases. Two new models cannot
            // claim the same lookup key (even when neither one shipped yet).
            for (const key of [m.id, m.githubLabel.slice(4), `${type}-${m.shortAlias}`]) {
                const owner = qualifiedOwners.get(key);
                if (owner !== undefined && owner !== m.id) invalid();
                qualifiedOwners.set(key, m.id);
            }
            ids.add(m.id); labels.add(m.githubLabel);
            return m;
        });
    }
    // Dot execution is separately negotiated with the external worker. A
    // static feed cannot introduce or change its routing/profile settings.
    const expected = bundledModelCatalog().agents.dot;
    if (expected.length !== agents.dot.length || agents.dot.some((row,i) => keys.some(k => row[k as keyof CatalogModel] !== expected[i][k as keyof CatalogModel]))) invalid();
    return { schemaVersion: 1, agents };
}
