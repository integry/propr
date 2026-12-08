import logger from '../utils/logger.js';
import { getConfig, saveConfig } from './configStore.js';
import { parseBooleanSetting } from './mergeConflictSettingsResolution.js';

// --- Plan dependency link read-back ---

/**
 * Instance-wide switch, stored as its own `system_configs` row: whether a graph epic reads
 * the GitHub "blocked by" links of its not-yet-started issues when the plan starts, resumes
 * or retries an issue, and schedules by them. On by default.
 */
export const PLAN_DEPENDENCY_LINKS_READBACK_CONFIG_KEY = 'plan_dependency_links_readback';
export const DEFAULT_PLAN_DEPENDENCY_LINKS_READBACK = true;

/** Whether link read-back is on. An absent or non-boolean value reads as the default (on). */
export async function loadPlanDependencyLinksReadback(
    readConfig: <T>(key: string, fallback: T) => Promise<T> = getConfig,
): Promise<boolean> {
    const raw = await readConfig<unknown>(PLAN_DEPENDENCY_LINKS_READBACK_CONFIG_KEY, DEFAULT_PLAN_DEPENDENCY_LINKS_READBACK);
    const parsed = parseBooleanSetting(raw);
    if (parsed === null && raw !== null && raw !== undefined) {
        logger.warn({ key: PLAN_DEPENDENCY_LINKS_READBACK_CONFIG_KEY, valueType: typeof raw }, 'Stored plan dependency link read-back setting is not a boolean; treating it as enabled');
    }
    return parsed ?? DEFAULT_PLAN_DEPENDENCY_LINKS_READBACK;
}

export async function savePlanDependencyLinksReadback(enabled: boolean): Promise<boolean> {
    if (typeof enabled !== 'boolean') {
        throw new Error('plan_dependency_links_readback must be a boolean');
    }
    await saveConfig(PLAN_DEPENDENCY_LINKS_READBACK_CONFIG_KEY, enabled);
    logger.info({ plan_dependency_links_readback: enabled }, 'Successfully saved plan dependency link read-back setting');
    return true;
}
