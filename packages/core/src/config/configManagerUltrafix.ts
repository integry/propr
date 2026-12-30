import logger from '../utils/logger.js';
import type { ConfigReadOptions } from './configStore.js';
import { getConfig, saveConfig } from './configManager.js';
import { validatePrReviewModelValue } from './prReviewModelValidator.js';
import { MAX_RUN_COST_CAP_USD, parseCostCapUsd } from '../budget/runCostCap.js';
import {
    DEFAULT_PR_REVIEW_USE_PANEL,
    DEFAULT_ULTRAFIX_REVIEW_EXCLUDE_AUTHOR, DEFAULT_ULTRAFIX_REVIEW_PANEL_SIZE,
    DEFAULT_ULTRAFIX_VALIDATION_MODE, isUltrafixReviewPanelSize, isUltrafixValidationMode,
    ultrafixReviewPanelSizeError, ultrafixValidationModeError,
    type UltrafixReviewPanelSettings, type UltrafixValidationMode,
} from '@propr/shared';

// --- PR Review Model ---

export async function loadPrReviewModel(options: { includeUnavailable?: boolean } = {}): Promise<string> {
    const model = await getConfig<string>('pr_review_model', '');
    if (typeof model !== 'string') {
        logger.warn({ stored_value: model }, 'Invalid pr_review_model in DB, using default');
        return '';
    }
    if (model !== '') {
        try {
            const result = await validatePrReviewModelValue(model);
            if (!result.valid) {
                // Editors must show the configured selection so a later form
                // echo cannot silently replace a retired model with default.
                // Execution callers keep the existing safe fallback.
                if (options.includeUnavailable && result.unavailableModel) return model;
                logger.warn({ stored_value: model, reason: result.error }, 'Stored pr_review_model is no longer valid, using default');
                return '';
            }
        } catch (error) {
            logger.warn({ stored_value: model, error: (error as Error).message }, 'Failed to validate pr_review_model (agent registry unavailable), returning stored value');
            return model;
        }
    }
    logger.debug({ pr_review_model: model }, 'Successfully loaded PR review model');
    return model;
}

export async function savePrReviewModel(model: string): Promise<boolean> {
    if (typeof model !== 'string') {
        throw new Error('pr_review_model must be a string');
    }
    const result = await validatePrReviewModelValue(model);
    if (!result.valid) {
        throw new Error(result.error ?? 'pr_review_model validation failed');
    }
    await saveConfig('pr_review_model', model);
    logger.info({ pr_review_model: model }, 'Successfully saved PR review model');
    return true;
}

// --- Ultrafix Settings ---

const DEFAULT_ULTRAFIX_RATING_GOAL = 7;
const DEFAULT_ULTRAFIX_MAX_CYCLES = 5;
const DEFAULT_ULTRAFIX_PAUSE_SECONDS = 60;
export const DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export async function loadUltrafixRatingGoal(): Promise<number> {
    const goal = await getConfig<number>('ultrafix_rating_goal', DEFAULT_ULTRAFIX_RATING_GOAL);
    if (typeof goal !== 'number' || isNaN(goal) || goal < 1 || goal > 10) {
        logger.warn({ stored_value: goal }, 'Invalid ultrafix_rating_goal in DB, using default');
        return DEFAULT_ULTRAFIX_RATING_GOAL;
    }
    logger.debug({ ultrafix_rating_goal: goal }, 'Successfully loaded ultrafix rating goal');
    return goal;
}

export async function saveUltrafixRatingGoal(goal: number): Promise<boolean> {
    if (!Number.isInteger(goal) || goal < 1 || goal > 10) {
        throw new Error('ultrafix_rating_goal must be an integer between 1 and 10');
    }
    await saveConfig('ultrafix_rating_goal', goal);
    logger.info({ ultrafix_rating_goal: goal }, 'Successfully saved ultrafix rating goal');
    return true;
}

export async function loadUltrafixMaxCycles(): Promise<number> {
    const cycles = await getConfig<number>('ultrafix_max_cycles', DEFAULT_ULTRAFIX_MAX_CYCLES);
    if (typeof cycles !== 'number' || isNaN(cycles) || !Number.isSafeInteger(cycles) || cycles < 1) {
        logger.warn({ stored_value: cycles }, 'Invalid ultrafix_max_cycles in DB, using default');
        return DEFAULT_ULTRAFIX_MAX_CYCLES;
    }
    logger.debug({ ultrafix_max_cycles: cycles }, 'Successfully loaded ultrafix max cycles');
    return cycles;
}

export async function saveUltrafixMaxCycles(cycles: number): Promise<boolean> {
    if (!Number.isInteger(cycles) || cycles < 1 || !Number.isSafeInteger(cycles)) {
        throw new Error('ultrafix_max_cycles must be a positive safe integer');
    }
    await saveConfig('ultrafix_max_cycles', cycles);
    logger.info({ ultrafix_max_cycles: cycles }, 'Successfully saved ultrafix max cycles');
    return true;
}

export async function loadUltrafixPauseSeconds(): Promise<number> {
    const pause = await getConfig<number>('ultrafix_pause_seconds', DEFAULT_ULTRAFIX_PAUSE_SECONDS);
    if (typeof pause !== 'number' || isNaN(pause) || !Number.isSafeInteger(pause) || pause < 0) {
        logger.warn({ stored_value: pause }, 'Invalid ultrafix_pause_seconds in DB, using default');
        return DEFAULT_ULTRAFIX_PAUSE_SECONDS;
    }
    logger.debug({ ultrafix_pause_seconds: pause }, 'Successfully loaded ultrafix pause seconds');
    return pause;
}

export async function saveUltrafixPauseSeconds(seconds: number): Promise<boolean> {
    if (!Number.isInteger(seconds) || seconds < 0 || !Number.isSafeInteger(seconds)) {
        throw new Error('ultrafix_pause_seconds must be a non-negative safe integer');
    }
    await saveConfig('ultrafix_pause_seconds', seconds);
    logger.info({ ultrafix_pause_seconds: seconds }, 'Successfully saved ultrafix pause seconds');
    return true;
}

// --- Spend cap ---

/**
 * Instance-wide per-run spend cap in USD, used when neither the task nor the
 * repository's workflow file sets one. 0 (the default) means no cap; a
 * malformed stored value is logged and also means no cap.
 */
export async function loadDefaultMaxCostUsd(): Promise<number> {
    const stored = await getConfig<unknown>('default_max_cost_usd', 0);
    return parseCostCapUsd(stored, 'default_max_cost_usd') ?? 0;
}

export async function saveDefaultMaxCostUsd(amount: number): Promise<boolean> {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > MAX_RUN_COST_CAP_USD) {
        throw new Error(`default_max_cost_usd must be a number from 0 (no cap) to ${MAX_RUN_COST_CAP_USD}`);
    }
    await saveConfig('default_max_cost_usd', amount);
    logger.info({ default_max_cost_usd: amount }, 'Successfully saved default per-run spend cap');
    return true;
}

/**
 * Instance default plan spend ceiling in USD, for plans that do not set their own
 * `maxPlanCostUsd`. 0 (the default) means no ceiling; a malformed stored value is
 * logged and also means no ceiling.
 */
export async function loadDefaultMaxPlanCostUsd(): Promise<number> {
    const stored = await getConfig<unknown>('default_max_plan_cost_usd', 0);
    return parseCostCapUsd(stored, 'default_max_plan_cost_usd') ?? 0;
}

export async function saveDefaultMaxPlanCostUsd(amount: number): Promise<boolean> {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > MAX_RUN_COST_CAP_USD) {
        throw new Error(`default_max_plan_cost_usd must be a number from 0 (no ceiling) to ${MAX_RUN_COST_CAP_USD}`);
    }
    await saveConfig('default_max_plan_cost_usd', amount);
    logger.info({ default_max_plan_cost_usd: amount }, 'Successfully saved default plan spend ceiling');
    return true;
}

// --- Unattended plan size ---

/** Default largest selection an unattended plan start (epic or auto-merge) accepts without acknowledgement. */
export const DEFAULT_PLAN_UNATTENDED_MAX_ISSUES = 25;
/** Upper bound for `plan_unattended_max_issues`; 0 disables the check. */
export const MAX_PLAN_UNATTENDED_MAX_ISSUES = 1000;

/**
 * Largest number of issues a plan may start as an epic or with auto-merge before the
 * start preflight refuses it. 0 disables the issue-count check (and only that check).
 */
export async function loadPlanUnattendedMaxIssues(): Promise<number> {
    const stored = await getConfig<unknown>('plan_unattended_max_issues', DEFAULT_PLAN_UNATTENDED_MAX_ISSUES);
    if (typeof stored !== 'number' || !Number.isSafeInteger(stored) || stored < 0 || stored > MAX_PLAN_UNATTENDED_MAX_ISSUES) {
        logger.warn({ stored_value: stored }, 'Invalid plan_unattended_max_issues in DB, using default');
        return DEFAULT_PLAN_UNATTENDED_MAX_ISSUES;
    }
    return stored;
}

export async function savePlanUnattendedMaxIssues(limit: number): Promise<boolean> {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_PLAN_UNATTENDED_MAX_ISSUES) {
        throw new Error(`plan_unattended_max_issues must be an integer from 0 (no limit) to ${MAX_PLAN_UNATTENDED_MAX_ISSUES}`);
    }
    await saveConfig('plan_unattended_max_issues', limit);
    logger.info({ plan_unattended_max_issues: limit }, 'Successfully saved unattended plan issue limit');
    return true;
}

// --- CI wait timeout ---

/**
 * How long an Ultrafix review may stay deferred waiting for CI before the loop
 * stops with "CI did not settle".
 */
export async function loadUltrafixCiWaitTimeoutMs(): Promise<number> {
    const timeout = await getConfig<number>('ultrafix_ci_wait_timeout_ms', DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS);
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 1) {
        logger.warn({ stored_value: timeout }, 'Invalid ultrafix_ci_wait_timeout_ms in DB, using default');
        return DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS;
    }
    return timeout;
}

export async function saveUltrafixCiWaitTimeoutMs(timeoutMs: number): Promise<boolean> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
        throw new Error('ultrafix_ci_wait_timeout_ms must be a positive safe integer');
    }
    await saveConfig('ultrafix_ci_wait_timeout_ms', timeoutMs);
    logger.info({ ultrafix_ci_wait_timeout_ms: timeoutMs }, 'Successfully saved ultrafix CI wait timeout');
    return true;
}

// --- Stall limit ---

/** Default `ultrafix_stall_limit`: reviews without a better score before the loop ends as `stalled`. */
export const DEFAULT_ULTRAFIX_STALL_LIMIT = 4;

/**
 * Consecutive Ultrafix reviews without a better score before the loop ends
 * with the outcome `stalled`. 0 turns the stall stop off; a malformed stored
 * value is logged and the default is used.
 */
export async function loadUltrafixStallLimit(): Promise<number> {
    const limit = await getConfig<unknown>('ultrafix_stall_limit', DEFAULT_ULTRAFIX_STALL_LIMIT);
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
        logger.warn({ stored_value: limit }, 'Invalid ultrafix_stall_limit in DB, using default');
        return DEFAULT_ULTRAFIX_STALL_LIMIT;
    }
    return limit;
}

export async function saveUltrafixStallLimit(limit: number): Promise<boolean> {
    if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new Error('ultrafix_stall_limit must be a non-negative safe integer (0 turns the stall stop off)');
    }
    await saveConfig('ultrafix_stall_limit', limit);
    logger.info({ ultrafix_stall_limit: limit }, 'Successfully saved ultrafix stall limit');
    return true;
}

// --- Validation mode ---

/**
 * Instance `ultrafix_validation`: when an Ultrafix loop validates findings
 * before a fix (`off`, `static`, `on_stall`). A `/ultrafix validate=` key and a
 * plan setting take precedence. A malformed stored value is logged and the
 * default (`on_stall`) is used.
 */
export async function loadUltrafixValidation(): Promise<UltrafixValidationMode> {
    const mode = await getConfig<unknown>('ultrafix_validation', DEFAULT_ULTRAFIX_VALIDATION_MODE);
    if (!isUltrafixValidationMode(mode)) {
        logger.warn({ stored_value: mode }, 'Invalid ultrafix_validation in DB, using default');
        return DEFAULT_ULTRAFIX_VALIDATION_MODE;
    }
    return mode;
}

export async function saveUltrafixValidation(mode: unknown): Promise<boolean> {
    if (!isUltrafixValidationMode(mode)) throw new Error(ultrafixValidationModeError('ultrafix_validation', mode));
    await saveConfig('ultrafix_validation', mode);
    logger.info({ ultrafix_validation: mode }, 'Successfully saved ultrafix validation mode');
    return true;
}

export interface UltrafixEscalationSettings {
    enabled: boolean;
    models: string[];
    patience: number;
    maxReasoningLevels: number;
}

/** Instance-wide policy; loops snapshot its ladder and check the master toggle live. */
export async function loadUltrafixEscalationSettings(): Promise<UltrafixEscalationSettings> {
    const [enabled, models, patience, levels] = await Promise.all([
        getConfig<unknown>('ultrafix_escalation_enabled', false),
        getConfig<unknown>('ultrafix_escalation_models', []),
        getConfig<unknown>('ultrafix_escalation_patience', 3),
        getConfig<unknown>('ultrafix_escalation_max_reasoning_levels', 2),
    ]);
    return {
        enabled: enabled === true,
        models: Array.isArray(models) ? models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0) : [],
        patience: typeof patience === 'number' && Number.isSafeInteger(patience) && patience >= 1 ? patience : 3,
        maxReasoningLevels: typeof levels === 'number' && Number.isSafeInteger(levels) && levels >= 0 ? levels : 2,
    };
}

// --- Multi-agent review panel ---

export async function loadUltrafixReviewPanelSize(options?: ConfigReadOptions): Promise<number> {
    const stored = await getConfig<unknown>('ultrafix_review_panel_size', DEFAULT_ULTRAFIX_REVIEW_PANEL_SIZE, options);
    if (!isUltrafixReviewPanelSize(stored)) {
        if (options?.fresh) throw new Error('Invalid ultrafix_review_panel_size setting');
        logger.warn({ stored_value: stored }, 'Invalid ultrafix_review_panel_size in DB, using default');
        return DEFAULT_ULTRAFIX_REVIEW_PANEL_SIZE;
    }
    return stored;
}

export async function saveUltrafixReviewPanelSize(size: number): Promise<boolean> {
    if (!isUltrafixReviewPanelSize(size)) {
        throw new Error(ultrafixReviewPanelSizeError('ultrafix_review_panel_size', size));
    }
    await saveConfig('ultrafix_review_panel_size', size);
    logger.info({ ultrafix_review_panel_size: size }, 'Successfully saved ultrafix review panel size');
    return true;
}

export async function loadUltrafixReviewModels(options?: ConfigReadOptions): Promise<string[]> {
    const stored = await getConfig<unknown>('ultrafix_review_models', [], options);
    if (!Array.isArray(stored)) {
        if (options?.fresh) throw new Error('Invalid ultrafix_review_models setting');
        logger.warn({ stored_value: stored }, 'Invalid ultrafix_review_models in DB, using default');
        return [];
    }
    if (options?.fresh && stored.some(m => typeof m !== 'string' || m.trim().length === 0)) throw new Error('Invalid ultrafix_review_models setting');
    return [...new Set(stored.filter((m): m is string => typeof m === 'string' && m.trim().length > 0).map(m => m.trim()))];
}

export async function saveUltrafixReviewModels(models: string[]): Promise<boolean> {
    if (!Array.isArray(models) || models.some(m => typeof m !== 'string' || !m.trim())) {
        throw new Error('ultrafix_review_models must be an ordered array of nonempty model names');
    }
    const normalized = [...new Set(models.map(m => m.trim()))];
    for (const model of normalized) {
        const result = await validatePrReviewModelValue(model);
        if (!result.valid) {
            throw new Error((result.error ?? 'ultrafix_review_models validation failed').replaceAll('pr_review_model', 'ultrafix_review_models'));
        }
    }
    await saveConfig('ultrafix_review_models', normalized);
    logger.info({ ultrafix_review_models: normalized }, 'Successfully saved ultrafix review models');
    return true;
}

export async function loadUltrafixReviewExcludeAuthor(options?: ConfigReadOptions): Promise<boolean> {
    const stored = await getConfig<unknown>('ultrafix_review_exclude_author', DEFAULT_ULTRAFIX_REVIEW_EXCLUDE_AUTHOR, options);
    if (typeof stored !== 'boolean') {
        if (options?.fresh) throw new Error('Invalid ultrafix_review_exclude_author setting');
        logger.warn({ stored_value: stored }, 'Invalid ultrafix_review_exclude_author in DB, using default');
        return DEFAULT_ULTRAFIX_REVIEW_EXCLUDE_AUTHOR;
    }
    return stored;
}

export async function saveUltrafixReviewExcludeAuthor(enabled: boolean): Promise<boolean> {
    if (typeof enabled !== 'boolean') {
        throw new Error('ultrafix_review_exclude_author must be a boolean');
    }
    await saveConfig('ultrafix_review_exclude_author', enabled);
    logger.info({ ultrafix_review_exclude_author: enabled }, 'Successfully saved ultrafix review exclude author setting');
    return true;
}

/** Instance-wide multi-agent review panel settings used by Ultrafix review cycles. */
export async function loadUltrafixReviewPanelSettings(options?: ConfigReadOptions): Promise<UltrafixReviewPanelSettings> {
    const [panelSize, models, excludeAuthor] = await Promise.all([
        loadUltrafixReviewPanelSize(options),
        loadUltrafixReviewModels(options),
        loadUltrafixReviewExcludeAuthor(options),
    ]);
    return { panelSize, models, excludeAuthor };
}

/** Whether plain `/review` commands also use the multi-agent review panel settings. */
export async function loadPrReviewUsePanel(options?: ConfigReadOptions): Promise<boolean> {
    const stored = await getConfig<unknown>('pr_review_use_panel', DEFAULT_PR_REVIEW_USE_PANEL, options);
    if (typeof stored !== 'boolean') {
        if (options?.fresh) throw new Error('Invalid pr_review_use_panel setting');
        logger.warn({ stored_value: stored }, 'Invalid pr_review_use_panel in DB, using default');
        return DEFAULT_PR_REVIEW_USE_PANEL;
    }
    return stored;
}

export async function savePrReviewUsePanel(enabled: boolean): Promise<boolean> {
    if (typeof enabled !== 'boolean') {
        throw new Error('pr_review_use_panel must be a boolean');
    }
    await saveConfig('pr_review_use_panel', enabled);
    logger.info({ pr_review_use_panel: enabled }, 'Successfully saved pr_review_use_panel setting');
    return true;
}
