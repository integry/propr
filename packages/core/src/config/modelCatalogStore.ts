import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { CATALOG_BYTE_LIMIT, parseCatalogManifest, parseModelCatalog, bundledModelCatalog, serializeModelCatalog, type ModelCatalog, type ModelCatalogManifest } from '@propr/shared';
import { getConfigStrict, getConfigWithClient, saveConfig } from './configStore.js';
import { db } from '../db/connection.js';
import { activateCatalogView } from './modelCatalogView.js';

const key = 'installed_model_catalog_v1';
/** Once catalogs update separately, an unlisted saved ID is not proof of retirement. A read failure must stop config migration, not discard operator picks. */
export async function hasInstalledModelCatalog(): Promise<boolean> { return (await getConfigStrict(key, null)) !== null; }
export const catalogDigest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const bundled = bundledModelCatalog();
const bundledRevision = catalogDigest(serializeModelCatalog(bundled));
export interface InstalledModelCatalog {
    revision: string;
    changedAt: string | null;
    source: 'bundled' | 'downloaded';
    agents: ModelCatalog['agents'];
}
const fallback: InstalledModelCatalog = { revision: bundledRevision, changedAt: null, source: 'bundled', agents: bundled.agents };
interface StoredCatalog { base: string; manifest: ModelCatalogManifest; raw: string }
let active = fallback;
let lastRead = 0;
let read: Promise<InstalledModelCatalog> | undefined;
export class ModelCatalogConflict extends Error {}
function unpack(value: StoredCatalog | null): InstalledModelCatalog {
    if (!value || value.base !== bundledRevision) return fallback;
    const manifest = parseCatalogManifest(value.manifest);
    if (typeof value.raw !== 'string' || Buffer.byteLength(value.raw) > CATALOG_BYTE_LIMIT || catalogDigest(value.raw) !== manifest.revision) throw new Error('Invalid stored catalog');
    const { agents } = parseModelCatalog(JSON.parse(value.raw));
    return { revision: manifest.revision, changedAt: manifest.changedAt, source: 'downloaded', agents };
}
function adopt(state: InstalledModelCatalog): void {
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
            if (before === active && (value?.manifest?.revision !== active.revision || value?.base !== bundledRevision || !value && active !== fallback)) adopt(unpack(value));
        } catch { /* Missing/unavailable storage falls back to the last good process view. */ }
        finally { lastRead = Date.now(); read = undefined; }
        return active;
    })();
    return read;
}
export async function persistModelCatalog(manifest: ModelCatalogManifest, raw: string, database: Knex = db, expectedRevision?: string): Promise<InstalledModelCatalog> {
    const row: StoredCatalog = { base: bundledRevision, manifest, raw };
    const installed = unpack(row);
    await database.transaction(async trx => {
        const previous = unpack(await getConfigWithClient<StoredCatalog | null>(key, null, trx, true));
        if (previous.revision === manifest.revision) return;
        if ((expectedRevision !== undefined && expectedRevision !== previous.revision) || (previous.changedAt && Date.parse(previous.changedAt) > Date.parse(manifest.changedAt))) throw new ModelCatalogConflict('A newer catalog has already been applied.');
        await saveConfig(key, row, trx);
    });
    adopt(installed);
    lastRead = Date.now();
    return installed;
}
