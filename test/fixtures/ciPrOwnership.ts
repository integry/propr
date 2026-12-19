import { before } from 'node:test';
import { db } from '../../packages/core/src/db/connection.js';
import { setPersistedConfig } from './persistedConfig.js';

/** The configured PR label for existing CI report fixtures; individual suites may change it. */
export function setupCiPrOwnership(): void {
    before(() => setPersistedConfig(db, 'pr_label', 'propr'));
}
export const readLabeledCiPr = async (sha: string) => ({ state: 'open', head: { sha }, labels: [{ name: 'propr' }] });
