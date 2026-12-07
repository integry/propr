import logger from '../utils/logger.js';
import { getConfig, saveConfig } from './configStore.js';
import { parseBooleanSetting } from './mergeConflictSettingsResolution.js';

// --- Epic tracking issue ---

/**
 * Instance-wide switch, stored as its own `system_configs` row: whether starting an epic plan
 * creates a GitHub tracking issue (`[Epic] <plan name>`) whose sub-issues are the plan's issues.
 * Off by default.
 */
export const EPIC_TRACKING_ISSUE_ENABLED_CONFIG_KEY = 'epic_tracking_issue_enabled';
export const DEFAULT_EPIC_TRACKING_ISSUE_ENABLED = false;

/** Whether epic tracking issues are on. An absent or non-boolean value reads as the default (off). */
export async function loadEpicTrackingIssueEnabled(
    readConfig: <T>(key: string, fallback: T) => Promise<T> = getConfig,
): Promise<boolean> {
    const raw = await readConfig<unknown>(EPIC_TRACKING_ISSUE_ENABLED_CONFIG_KEY, DEFAULT_EPIC_TRACKING_ISSUE_ENABLED);
    const parsed = parseBooleanSetting(raw);
    if (parsed === null && raw !== null && raw !== undefined) {
        logger.warn({ key: EPIC_TRACKING_ISSUE_ENABLED_CONFIG_KEY, valueType: typeof raw }, 'Stored epic tracking issue setting is not a boolean; treating it as disabled');
    }
    return parsed ?? DEFAULT_EPIC_TRACKING_ISSUE_ENABLED;
}

export async function saveEpicTrackingIssueEnabled(enabled: boolean): Promise<boolean> {
    if (typeof enabled !== 'boolean') {
        throw new Error('epic_tracking_issue_enabled must be a boolean');
    }
    await saveConfig(EPIC_TRACKING_ISSUE_ENABLED_CONFIG_KEY, enabled);
    logger.info({ epic_tracking_issue_enabled: enabled }, 'Successfully saved epic tracking issue setting');
    return true;
}
