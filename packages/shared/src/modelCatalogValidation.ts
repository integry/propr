import { AGENT_TYPES, type AgentType } from './modelDefinitions.js';
import type { CatalogModel, ModelCatalog, ModelCatalogManifest } from './modelCatalogFeed.js';

export const CATALOG_BYTE_LIMIT = 1024 * 1024;
export const CATALOG_MANIFEST_BYTE_LIMIT = 4096;
export const CATALOG_HISTORY_LIMIT = 32;
export const isCatalogRevision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exact = (obj: Record<string, unknown>, keys: readonly string[]) => Object.keys(obj).every(k => keys.includes(k));
function invalid(): never { throw new Error('Unsupported or invalid model catalog'); }
const safeId = (v: unknown): v is string => typeof v === 'string' && v.length <= 160 && /^[a-z0-9][a-z0-9._:/-]*$/.test(v)
    && v.split(/[/:]/).every(part => !!part && !part.startsWith('.') && !part.startsWith('-')) && !v.includes('..') && !(v in Object.prototype);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 120 && /^[\p{L}\p{N} ()+.,_:/-]+$/u.test(v);
const keys = ['id','name','shortName','shortAlias','githubLabel','contextWindow','maxTokens','openRouterId','minAgentVersion','cliEffort','lifecycle'];
const providers: Record<AgentType, RegExp> = { claude: /^claude-[a-z0-9][a-z0-9._-]*$/, codex: /^(?:gpt-[a-z0-9]|o[1-9]|codex-[a-z0-9])[a-z0-9._-]*$/, antigravity: /^antigravity-[a-z0-9][a-z0-9._-]*$/, opencode: /^opencode-[a-z0-9][a-z0-9._/-]*$/, vibe: /^(?:mistral|devstral|zai-|vibe-)[a-z0-9._-]*$/, pi: /^pi-[a-z0-9-]+\//, grok: /^grok-[a-z0-9][a-z0-9._-]*$/, dot: /^dot-/ };
// A v1 wire exception, not the current release's model/retirement table.
const irregularLabel = (type: AgentType, m: Record<string, unknown>) => type === 'codex'
    && m.id === 'gpt-5.3-codex-spark' && m.shortAlias === 'codex-spark' && m.githubLabel === 'llm-codex-spark';
export function parseCatalogManifest(input: unknown): ModelCatalogManifest {
    if (!plain(input) || !exact(input, ['schemaVersion','revision','changedAt','previousRevisions']) || input.schemaVersion !== 1 || !isCatalogRevision(input.revision)
        || typeof input.changedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(input.changedAt)
        || !Number.isFinite(Date.parse(input.changedAt))) invalid();
    const history = input.previousRevisions;
    if (history !== undefined && (!Array.isArray(history) || history.length > CATALOG_HISTORY_LIMIT
        || !Array.from(history).every(rev => isCatalogRevision(rev) && rev !== input.revision)
        || new Set(history).size !== history.length)) invalid();
    return { schemaVersion: 1, revision: input.revision, changedAt: input.changedAt,
        ...(history === undefined ? {} : { previousRevisions: [...history] }) };
}
/** Release-independent validation of downloaded v1 data. The consumer must
 * reconcile selectors and compatibility routes against its installed runtime;
 * these rules must also accept the v1 JSON produced by newer releases. */
export function parseCatalogRow(type: AgentType, input: unknown): CatalogModel {
    if (!plain(input) || !exact(input, keys) || !safeId(input.id) || !providers[type].test(input.id)
        || !text(input.name) || !text(input.shortName) || !safeId(input.shortAlias) || !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(input.shortAlias)
        || (input.githubLabel !== `llm-${type}-${input.shortAlias}` && !irregularLabel(type, input))
        || (input.lifecycle !== 'active' && input.lifecycle !== 'legacy')
        || typeof input.contextWindow !== 'string'
        || (!/^\d{1,8}(?:\.\d{1,3})?[KMB]?$/i.test(input.contextWindow) && !(type === 'dot' && input.contextWindow === ''))
        || typeof input.maxTokens !== 'number' || !Number.isSafeInteger(input.maxTokens) || input.maxTokens < (type === 'dot' ? 0 : 1) || input.maxTokens > 1e9
        || (!safeId(input.openRouterId) && !(type === 'dot' && input.openRouterId === ''))
        || (input.minAgentVersion !== undefined && (typeof input.minAgentVersion !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(input.minAgentVersion)))
        || (input.cliEffort !== undefined && (type !== 'antigravity' || typeof input.cliEffort !== 'boolean'))) invalid();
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
            const m = parseCatalogRow(type, row);
            if (ids.has(m.id) || labels.has(m.githubLabel)) invalid();
            // Routing also accepts qualified aliases. Two models cannot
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
    return { schemaVersion: 1, agents };
}
