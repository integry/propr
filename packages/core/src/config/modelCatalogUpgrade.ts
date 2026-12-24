import { createHash } from 'node:crypto';
import {
    AGENT_TYPES, ANTIGRAVITY_COMPATIBILITY_ALIASES, ANTIGRAVITY_COMPATIBILITY_ROUTES, CLAUDE_RETAINED_MODELS,
    OPENCODE_RETIRED_MODEL_ALIASES, OPENCODE_RETIRED_MODEL_ROUTES, PI_RETIRED_MODEL_ALIASES, PI_RETIRED_MODEL_ROUTES,
    claudeModelRetirement, currentVibeModel, parseCatalogRow, parseModelCatalog, type AgentType, type CatalogModel, type ModelCatalog,
} from '@propr/shared';
import { MODEL_ALIASES } from './legacyClaudeAliases.js';

interface Identity { id: string; shortAlias: string; githubLabel: string }
export type CatalogPins = Partial<Record<AgentType, Identity[]>>;
const names = (type: AgentType, m: Identity) => [m.id, m.githubLabel.slice(4), `${type}-${m.shortAlias}`];
const hasRoute = (key: string) => ['default', 'auto', 'latest'].includes(key) || [ANTIGRAVITY_COMPATIBILITY_ALIASES, ANTIGRAVITY_COMPATIBILITY_ROUTES,
    OPENCODE_RETIRED_MODEL_ROUTES, OPENCODE_RETIRED_MODEL_ALIASES, PI_RETIRED_MODEL_ROUTES, PI_RETIRED_MODEL_ALIASES,
    MODEL_ALIASES].some(map => Object.hasOwn(map, key)) || currentVibeModel(key) !== key;
const excludedId = (id: string) => hasRoute(id) || !!claudeModelRetirement(id) || CLAUDE_RETAINED_MODELS.some(m => m.id === id);
const same = (left: CatalogModel | undefined, right: CatalogModel) => JSON.stringify(left) === JSON.stringify(right);

export function catalogPins(catalog: ModelCatalog, bundled: ModelCatalog): CatalogPins {
    const pins: CatalogPins = {};
    for (const type of AGENT_TYPES) {
        const shipped = new Set(bundled.agents[type].map(m => m.id));
        pins[type] = catalog.agents[type].filter(m => !shipped.has(m.id)).map(({ id, shortAlias, githubLabel }) => ({ id, shortAlias, githubLabel }));
    }
    return pins;
}

function safeIdentity(type: AgentType, row: CatalogModel, candidate: Identity, { owners, bare }: { owners: Map<string, string>; bare: Map<string, string> }): CatalogModel | undefined {
    if (candidate.id !== row.id) return;
    let m: CatalogModel;
    try {
        m = parseCatalogRow(type, { ...row, shortAlias: candidate.shortAlias, githubLabel: candidate.githubLabel });
    } catch { return; }
    const keys = names(type, m);
    if (keys.some(key => hasRoute(key) || (owners.has(key) && owners.get(key) !== m.id))) return;
    if (hasRoute(m.shortAlias) || (bare.has(m.shortAlias) && bare.get(m.shortAlias) !== m.id)) return;
    for (const key of keys) owners.set(key, m.id);
    bare.set(m.shortAlias, m.id);
    return m;
}

// Preserve an old stable nickname such as "astra" without preventing the
// *new* Astra model from being selected. Usage always passes its exact full ID.
function fallbackIdentity(type: AgentType, m: CatalogModel, digest: boolean): Identity {
    const stem = m.id.replace(/[^a-z0-9.-]/g, '-');
    const suffix = createHash('sha256').update(m.id).digest('hex').slice(0, 12);
    const shortAlias = digest || stem.length > 48 ? `model-${suffix}` : stem;
    return { id: m.id, shortAlias, githubLabel: `llm-${type}-${shortAlias}` };
}

type NewRow = { type: AgentType; model: CatalogModel; pin?: Identity };
function collectRows(type: AgentType, state: { oldBaseline: ModelCatalog; downloaded: ModelCatalog; current: ModelCatalog; pins: CatalogPins; out: ModelCatalog; owners: Map<string, string>; bare: Map<string, string> }): NewRow[] {
    const { oldBaseline, downloaded, current, pins, out, owners, bare } = state;
    const candidates: NewRow[] = [];
    const old = new Map(oldBaseline.agents[type].map(m => [m.id, m]));
    const currentRows = new Map(current.agents[type].map(m => [m.id, m]));
    const incoming = new Map(downloaded.agents[type].map(m => [m.id, m]));
    const saved = new Map((pins[type] ?? []).map(m => [m.id, m]));
    const catalog: CatalogModel[] = [];
    for (const local of currentRows.values()) {
        if (!same(old.get(local.id), local)) catalog.push(local); // newly shipped row/correction
        else {
            const next = incoming.get(local.id);
            if (next) catalog.push({ ...next, shortAlias: local.shortAlias, githubLabel: local.githubLabel });
        }
    }
    out.agents[type] = catalog;
    for (const m of incoming.values()) {
        if (old.has(m.id) || currentRows.has(m.id) || excludedId(m.id)) continue;
        if ((owners.has(m.id) && owners.get(m.id) !== m.id) || (bare.has(m.id) && bare.get(m.id) !== m.id)) continue;
        owners.set(m.id, m.id); // an alias cannot displace another actual ID
        candidates.push({ type, model: m, pin: saved.get(m.id) });
    }
    return candidates;
}

/**
 * Reconcile a verified wire catalog with *this* release. Pure and deterministic
 * both on initial application and later startup, including upgrades. A new
 * local retirement/identity always wins. No agent selections participate.
 */
export function reconcileCatalogUpgrade(oldBaseline: ModelCatalog, downloaded: ModelCatalog, current: ModelCatalog, pins: CatalogPins = {}): ModelCatalog {
    const out = structuredClone(current);
    const owners = new Map<string, string>(), bare = new Map<string, string>();
    for (const type of AGENT_TYPES) for (const model of current.agents[type]) {
        for (const name of names(type, model)) owners.set(name, model.id);
        if (!bare.has(model.shortAlias)) bare.set(model.shortAlias, model.id);
    }
    for (const type of AGENT_TYPES) {
        if (type === 'dot') continue;
        const offered = new Map(downloaded.agents[type].map(m => [m.id,m]));
        for (const pin of pins[type] ?? []) {
            const row = offered.get(pin.id);
            if (row && !excludedId(row.id)) safeIdentity(type, row, pin, {owners,bare});
        }
    }
    const candidates = AGENT_TYPES.flatMap(type => type === 'dot' ? [] : collectRows(type, { oldBaseline, downloaded, current, pins, out, owners, bare }));
    // Reserve all still-supported learned aliases before admitting any new
    // models, irrespective of how a subsequent feed orders its providers.
    candidates.sort((a, b) => Number(!!b.pin) - Number(!!a.pin));
    for (const { type, model, pin } of candidates) {
        if (out.agents[type].length >= 512) continue;
        const chosen = [pin, model, fallbackIdentity(type, model, false), fallbackIdentity(type, model, true)]
            .reduce<CatalogModel | undefined>((result, candidate) => result ?? (candidate && safeIdentity(type, model, candidate, {owners,bare})), undefined);
        if (chosen) out.agents[type].push(chosen);
    }
    for (const type of AGENT_TYPES) {
        if (!out.agents[type].length) out.agents[type] = current.agents[type];
        if (type === 'dot') continue;
        // The list is display order, never an instruction to switch defaults.
        const position = new Map(downloaded.agents[type].map((m, index) => [m.id, index]));
        out.agents[type].sort((a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity));
    }
    return parseModelCatalog(out);
}
