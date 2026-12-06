import logger from '../utils/logger.js';
import { getConfig, saveConfig } from './configStore.js';
import { parseBooleanSetting } from './mergeConflictSettingsResolution.js';

// --- ProPR review status publication ---

/**
 * Instance-wide switch, stored as its own `system_configs` row: whether ProPR
 * publishes its review result as a `ProPR review` check run or commit status
 * on the reviewed head commit. On by default.
 */
export const REVIEW_STATUS_CHECK_ENABLED_CONFIG_KEY = 'review_status_check_enabled';
export const DEFAULT_REVIEW_STATUS_CHECK_ENABLED = true;

/** Whether review status publication is on. An absent or non-boolean value reads as the default (on). */
export async function loadReviewStatusCheckEnabled(
    readConfig: <T>(key: string, fallback: T) => Promise<T> = getConfig,
): Promise<boolean> {
    const raw = await readConfig<unknown>(REVIEW_STATUS_CHECK_ENABLED_CONFIG_KEY, DEFAULT_REVIEW_STATUS_CHECK_ENABLED);
    const parsed = parseBooleanSetting(raw);
    if (parsed === null && raw !== null && raw !== undefined) {
        logger.warn({ key: REVIEW_STATUS_CHECK_ENABLED_CONFIG_KEY, valueType: typeof raw }, 'Stored review status setting is not a boolean; treating it as enabled');
    }
    return parsed ?? DEFAULT_REVIEW_STATUS_CHECK_ENABLED;
}

export async function saveReviewStatusCheckEnabled(enabled: boolean): Promise<boolean> {
    if (typeof enabled !== 'boolean') {
        throw new Error('review_status_check_enabled must be a boolean');
    }
    await saveConfig(REVIEW_STATUS_CHECK_ENABLED_CONFIG_KEY, enabled);
    logger.info({ review_status_check_enabled: enabled }, 'Successfully saved review status publication setting');
    return true;
}
