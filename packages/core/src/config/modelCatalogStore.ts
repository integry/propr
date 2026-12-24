import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { CATALOG_BYTE_LIMIT, parseCatalogManifest, parseModelCatalog, bundledModelCatalog, serializeModelCatalog, type ModelCatalog, type ModelCatalogManifest } from '@propr/shared';
import { getConfigStrict, saveConfig } from './configStore.js';
import { db } from '../db/connection.js';
import { catalogPins, reconcileCatalogUpgrade, type CatalogPins } from './modelCatalogUpgrade.js';
import { activateCatalogView } from './modelCatalogView.js';

const key = 'installed_model_catalog_v1';
/** Once catalogs update separately, an unlisted saved ID is not proof of retirement. A read failure must stop config migration, not discard operator picks. */
export async function hasInstalledModelCatalog(): Promise<boolean> { return !!await db('system_configs').where({key}).first('key'); }
export const catalogDigest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const bundled = bundledModelCatalog();
const baseline = serializeModelCatalog(bundled);
const bundledRevision = catalogDigest(baseline);
// Internal only: JSON responses contain the installed source revision, not this per-process guard.
const changedBundle = Symbol('changed bundled catalog revision');
export interface InstalledModelCatalog {
    [changedBundle]?: string;
    revision: string;
    changedAt: string | null;
    source: 'bundled' | 'downloaded';
    /** revision/changedAt name the applied feed. The effective list also incorporates this application’s newer bundled changes. */
    reconciledWithBundled?: boolean;
    agents: ModelCatalog['agents'];
}
const fallback: InstalledModelCatalog = { revision: bundledRevision, changedAt: null, source: 'bundled', agents: bundled.agents };
interface StoredCatalog { base: string; baseline: string; pins: CatalogPins; manifest: ModelCatalogManifest; raw: string }
let active = fallback;
let lastRead = 0;
let loadedKey: string | null = null;
let read: Promise<InstalledModelCatalog> | undefined;
export class ModelCatalogConflict extends Error { }
/** A differing digest or a newer-looking wall clock does not prove that web
 * publication has caught up with a newly installed application. A continuously
 * updated installation can advance transitively from its last applied digest. */
export function catalogCanAdvance(installed: InstalledModelCatalog, manifest: ModelCatalogManifest): boolean {
    const precedes = (revision: string) => manifest.revision === revision || !!manifest.previousRevisions?.includes(revision);
    return precedes(installed.revision) && (!installed[changedBundle] || precedes(installed[changedBundle]))
        && (!installed.changedAt || Date.parse(manifest.changedAt) >= Date.parse(installed.changedAt));
}
function unpack(value: StoredCatalog | null): InstalledModelCatalog {
    if (!value) return fallback;
    const manifest = parseCatalogManifest(value.manifest);
    if (typeof value.raw !== 'string' || Buffer.byteLength(value.raw) > CATALOG_BYTE_LIMIT || catalogDigest(value.raw) !== manifest.revision) throw new Error('Invalid stored catalog');
    const input: unknown = JSON.parse(value.raw);
    const remote = parseModelCatalog(input);
    let original = bundled;
    if (value.base !== bundledRevision) {
        if (typeof value.baseline !== 'string' || Buffer.byteLength(value.baseline) > CATALOG_BYTE_LIMIT || catalogDigest(value.baseline) !== value.base) throw new Error('Invalid stored catalog baseline');
        original = parseModelCatalog(JSON.parse(value.baseline));
    }
    const catalog = reconcileCatalogUpgrade(original, remote, bundled, value.pins);
    const combined = catalogDigest(serializeModelCatalog(catalog)) !== manifest.revision;
    return { revision: manifest.revision, changedAt: manifest.changedAt, source: 'downloaded', agents: catalog.agents, ...(value.base !== bundledRevision && manifest.revision !== bundledRevision && !manifest.previousRevisions?.includes(bundledRevision) && { [changedBundle]: bundledRevision }), ...(combined && { reconciledWithBundled: true }) };
}
function adopt(state: InstalledModelCatalog, token: string | null): void {
    loadedKey = token;
    active = state;
    activateCatalogView(state.source === 'downloaded' ? { schemaVersion: 1, agents: state.agents } : undefined);
}
// Every process reconciles at startup and on subsequent agent reads. No
// Redis delivery or image rebuild is required; outages keep the last good view.
export async function refreshInstalledCatalog(force = false): Promise<InstalledModelCatalog> {
    if (!force && Date.now() - lastRead < 30_000) return active;
    if (read) return read;
    const before = active;
    read = (async () => {
        try {
            const value = await getConfigStrict<StoredCatalog | null>(key, null);
            // Do not let an older read overwrite a local concurrent apply.
            const token = value ? value.base + ':' + value.manifest.revision : null;
            if (before === active && token !== loadedKey) adopt(unpack(value), token);
        } catch { /* Missing/unavailable storage falls back to the last good process view. */ }
        finally { lastRead = Date.now(); read = undefined; }
        return active;
    })();
    return read;
}
export async function persistModelCatalog(manifest: ModelCatalogManifest, raw: string, database: Knex = db, expectedRevision?: string): Promise<InstalledModelCatalog> {
    const row: StoredCatalog = { base: bundledRevision, baseline, pins: {}, manifest, raw };
    // Reject invalid bytes before opening a write transaction.
    if (Buffer.byteLength(raw) > CATALOG_BYTE_LIMIT || catalogDigest(raw) !== manifest.revision) throw new Error('Invalid stored catalog');
    parseCatalogManifest(manifest);
    const latest = parseModelCatalog(JSON.parse(raw));
    const result = await database.transaction(async trx => {
        // Surface database errors, but allow a manual verified repair of a
        // corrupt record. Another committed writer is still checked below.
        const existing = await trx('system_configs').where({key}).first('value');
        let previous = fallback;
        let corrupt = false;
        if (existing) {
            try { previous = unpack(typeof existing.value === 'string' ? JSON.parse(existing.value) : existing.value); }
            catch { previous = active; corrupt = true; }
        }
        if (!corrupt && previous.revision === manifest.revision) return previous;
        if ((expectedRevision !== undefined && expectedRevision !== previous.revision) || !catalogCanAdvance(previous, manifest)) throw new ModelCatalogConflict('The published catalog is not a verified successor of your installed catalog. Check again after publication or update ProPR.');
        row.pins = catalogPins(reconcileCatalogUpgrade(bundled, latest, bundled, catalogPins({ schemaVersion: 1, agents: previous.agents }, bundled)), bundled);
        const installed = unpack(row);
        await saveConfig(key, row, trx);
        return installed;
    });
    adopt(result, null); // First subsequent read records the persisted base/revision pair.
    lastRead = Date.now();
    return result;
}
