import type { PluginManifest } from '@propr/shared';
import logger from '../utils/logger.js';

/** The plugins this ProPR offers, in catalog order. */
export type PluginCatalogSource = () => Promise<readonly PluginManifest[]>;

interface PluginRegistryModule { officialPlugins(): { manifest: PluginManifest }[] }
// Not a literal import: Core stays buildable and runnable where the registry
// package is not part of the image; the catalog is then empty.
const REGISTRY_MODULE = '@propr/plugins';
let warned = false;

/** An unavailable registry is not evidence that an installed plugin was removed. */
export type PluginCatalogSnapshotSource = () => Promise<readonly PluginManifest[] | undefined>;

export const readOfficialPluginCatalog: PluginCatalogSnapshotSource = async () => {
  try {
    const registry = await import(REGISTRY_MODULE) as PluginRegistryModule;
    return registry.officialPlugins().map(plugin => plugin.manifest);
  } catch (error) {
    if (!warned) { warned = true; logger.warn({ error: error instanceof Error ? error.message : String(error) }, '[plugins] Official plugin registry unavailable; no plugins are offered'); }
    return undefined;
  }
};

/** The plugins offered by management and dispatch, subject to the development flag. */
export const officialPluginCatalog: PluginCatalogSource = async () => await readOfficialPluginCatalog() ?? [];
