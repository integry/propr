/**
 * The `onPrerequisitesLanded` setting of a plan and the execution settings a `generate_and_start` plan starts
 * with, as stored in its `context_config`; the chain that acts on them is `planDeferredGeneration`.
 */
import { ULTRAFIX_MODEL_TOKEN, type UltrafixRoles } from '@propr/shared';
import type { Knex } from 'knex';
import { listPlanPrerequisites } from './planPrerequisites.js';
import { RETIRED_TRACKING_KEY } from './epicTrackingIssueStore.js';
import { lockPlanRow } from './planStartAdmission.js';
import type { PlanStartRequest, PlanStartSource } from './planWaitingStart.js';

export const ON_PREREQUISITES_LANDED_VALUES = ['none', 'generate', 'generate_and_start'] as const;
export type OnPrerequisitesLanded = (typeof ON_PREREQUISITES_LANDED_VALUES)[number];

export function isOnPrerequisitesLanded(value: unknown): value is OnPrerequisitesLanded {
    return typeof value === 'string' && (ON_PREREQUISITES_LANDED_VALUES as readonly string[]).includes(value);
}

/** One model an issue is implemented with. */
export interface DeferredExecutionModel { agent_alias: string; model_name: string }

/**
 * The execution settings a `generate_and_start` plan starts with: the settings `implement_plan` takes,
 * without an issue list (every generated issue is started). Stored in the execution-settings keys of
 * `context_config` (`useEpic`, `autoMerge`, `epicOnComplete`, `runUltrafix`, `ultrafixGoal`,
 * `ultrafixMaxCycles`, `ultrafixValidation`, `maxPlanCostUsd`), with the models as `executionModels`
 * and the epic scheduling as `epicExecution`, `maxParallel` and `epicAdvanceOn`.
 */
export interface DeferredExecutionSettings extends UltrafixRoles {
    models: DeferredExecutionModel[];
    useEpic?: boolean;
    autoMerge?: boolean;
    epicExecution?: 'sequential' | 'parallel' | 'graph';
    maxParallel?: number;
    epicAdvanceOn?: 'merged' | 'terminal';
    epicOnComplete?: 'none' | 'review' | 'merge';
    runUltrafix?: boolean;
    ultrafixGoal?: number;
    ultrafixMaxCycles?: number;
    ultrafixValidation?: 'off' | 'static' | 'on_stall';
    maxPlanCostUsd?: number;
}

/** Who saved the setting: the start runs on their behalf, through the path they saved it on. */
export type DeferredStartRequester = PlanStartRequest['requestedBy'] & { source: PlanStartSource };

export type PlanDeferredGenerationErrorCode =
    | 'PLAN_DEFERRED_GENERATION_INVALID'
    | 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES'
    | 'PLAN_DEFERRED_GENERATION_NOT_DRAFT'
    | 'PLAN_EXECUTION_SETTINGS_REQUIRED';

/** A refused `onPrerequisitesLanded` change; `status` is the HTTP status the routes answer with. */
export class PlanDeferredGenerationError extends Error {
    constructor(readonly code: PlanDeferredGenerationErrorCode, message: string, readonly status: number) {
        super(message);
        this.name = 'PlanDeferredGenerationError';
    }
}

/**
 * The steps the marker records: the last one this chain completed (`stopped`: a step failed).
 * `start_requested`: the start is stored and has not run yet; `done`: the chain completed (a `generate`
 * plan was notified, a `generate_and_start` plan's start ran).
 */
export type DeferredStep = 'generating' | 'generated' | 'publishing' | 'published' | 'start_requested' | 'done' | 'stopped';

export interface DeferredMarker {
    runId: string;
    step: DeferredStep;
    startedAt?: string;
    /** For `stopped`: which step failed and why. */
    failedStep?: 'generation' | 'publish' | 'start';
    reason?: string;
    /** For `stopped` at publish: the issues an interrupted publication had created (it was not resumed; a person finishes it). */
    publishedIssues?: number[];
    /**
     * For `stopped`: the failure notification is owed. Stored with the failure and removed once the
     * notification is recorded, so the recovery sweep delivers one that could not be recorded then
     * (it is deduplicated) without retrying the failed step.
     */
    notificationPending?: boolean;
    /**
     * For `publishing`: when the publication was claimed (or reclaimed by a recovery). A claim older than
     * the publication lease is one whose process stopped: the recovery sweep reconciles what it published.
     */
    publishingAt?: string;
    /** A publish-stopped marker written after the callback returned or its committed result was reconciled. */
    publicationStopped?: true;
    /** For `start_requested` and after: when the start was stored (it names the start's refusal, if any). */
    requestedAt?: string;
    /**
     * The terminal generation event (`generated` or `generation_failed`) is owed: stored with the step that
     * records the generation's outcome and removed once the (deduplicated) event is in the journal, so the
     * recovery sweep appends one a stop or a failed append left out.
     */
    pendingEvent?: DeferredPendingEvent;
}

/** A journal event the chain owes, as it is appended. */
export interface DeferredPendingEvent {
    type: 'generated' | 'generation_failed';
    dedupeKey: string;
    payload: Record<string, unknown>;
}

/** The context_config key of the setting, of the marker and of the requester. */
export const SETTING_KEY = 'onPrerequisitesLanded';
export const MARKER_KEY = 'deferredGeneration';
/** Exact publication claim whose terminal execution results were committed atomically. */
export const PUBLICATION_RECEIPT_KEY = 'deferredPublicationReceipt';
export type DeferredPublicationReceipt = Required<Pick<DeferredMarker, 'runId' | 'publishingAt'>>;
export const REQUESTER_KEY = 'deferredStartRequestedBy';

export type Config = Record<string, unknown>;

export function parseConfig(raw: unknown): Config {
    if (!raw) return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) return { ...(raw as Config) };
    if (typeof raw !== 'string') return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Config : {};
    } catch {
        return {};
    }
}

export function markerOf(config: Config): DeferredMarker | null {
    const marker = config[MARKER_KEY] as DeferredMarker | undefined;
    return marker && typeof marker === 'object' && typeof marker.runId === 'string' && typeof marker.step === 'string' ? marker : null;
}

export function settingOf(config: Config): OnPrerequisitesLanded {
    return isOnPrerequisitesLanded(config[SETTING_KEY]) ? config[SETTING_KEY] : 'none';
}

function isModel(value: unknown): value is DeferredExecutionModel {
    const model = value as DeferredExecutionModel | null;
    return Boolean(model) && typeof model!.agent_alias === 'string' && model!.agent_alias.trim() !== ''
        && typeof model!.model_name === 'string' && model!.model_name.trim() !== '';
}

/** The stored execution settings of a `generate_and_start` plan, or null when no models are stored. */
export function storedDeferredExecutionSettings(contextConfig: unknown): DeferredExecutionSettings | null {
    const config = parseConfig(contextConfig);
    const models = Array.isArray(config.executionModels) ? config.executionModels.filter(isModel) : [];
    if (!models.length) return null;
    const settings: DeferredExecutionSettings = { models: models.map(model => ({ agent_alias: model.agent_alias, model_name: model.model_name })) };
    const copy = <K extends keyof DeferredExecutionSettings>(key: K, valid: (value: unknown) => boolean) => {
        if (valid(config[key])) settings[key] = config[key] as DeferredExecutionSettings[K];
    };
    const bool = (value: unknown) => typeof value === 'boolean';
    const positive = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0;
    copy('useEpic', bool);
    copy('autoMerge', bool);
    copy('epicExecution', value => value === 'sequential' || value === 'parallel' || value === 'graph');
    copy('maxParallel', positive);
    copy('epicAdvanceOn', value => value === 'merged' || value === 'terminal');
    copy('epicOnComplete', value => value === 'none' || value === 'review' || value === 'merge');
    copy('runUltrafix', bool);
    copy('independent', bool);
    for (const key of ['reviewModel', 'fixModel'] as const) copy(key, value => typeof value === 'string' && ULTRAFIX_MODEL_TOKEN.test(value));
    copy('ultrafixGoal', positive);
    copy('ultrafixMaxCycles', positive);
    copy('ultrafixValidation', value => value === 'off' || value === 'static' || value === 'on_stall');
    copy('maxPlanCostUsd', positive);
    return settings;
}

/** The start request's arguments: `implement_plan` arguments for MCP, the execution-queue start body for REST. */
export function deferredStartArgs(source: PlanStartSource, { repository, planId, issues }: { repository: string; planId: string; issues: number[] }, settings: DeferredExecutionSettings): Record<string, unknown> {
    const { models, ...rest } = settings;
    const defined = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined && value !== null));
    if (source === 'mcp') return { repository, planId, issues, models, ...defined };
    // The REST start applies `epicAdvanceOn` to the epic it creates (a sequential one; a graph advances on merge only,
    // and the save refuses a graph with any other policy). It is meaningless without an epic, so it is not passed then.
    if (defined.useEpic !== true) delete defined.epicAdvanceOn;
    return { models, ...defined };
}

/** What the plan surfaces report about the setting. */
export interface PlanDeferredGenerationState {
    onPrerequisitesLanded: OnPrerequisitesLanded;
    /** The stored execution settings a `generate_and_start` start uses; null when none are stored. */
    executionSettings: DeferredExecutionSettings | null;
    /** How far the deferred chain got: null before it ran. */
    progress: { runId: string; step: DeferredStep; failedStep?: string; reason?: string } | null;
}

/** The setting, the stored execution settings and the chain's progress, from a plan's `context_config`. */
export function readPlanDeferredGeneration(contextConfig: unknown): PlanDeferredGenerationState {
    const config = parseConfig(contextConfig);
    const marker = markerOf(config);
    return {
        onPrerequisitesLanded: settingOf(config),
        executionSettings: storedDeferredExecutionSettings(config),
        progress: marker ? { runId: marker.runId, step: marker.step, ...(marker.failedStep ? { failedStep: marker.failedStep, reason: marker.reason } : {}) } : null,
    };
}

/** Validates execution settings given with the setting; throws `PLAN_DEFERRED_GENERATION_INVALID`. */
export function parseDeferredExecutionSettings(value: unknown): DeferredExecutionSettings {
    const invalid = (message: string) => new PlanDeferredGenerationError('PLAN_DEFERRED_GENERATION_INVALID', message, 400);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('executionSettings must be an object');
    const input = value as Record<string, unknown>;
    if (Array.isArray(input.issues) || input.issues !== undefined) throw invalid('executionSettings takes no issue list: every generated issue is started');
    if (!Array.isArray(input.models) || !input.models.length || input.models.length > 4 || !input.models.every(isModel)) {
        throw invalid('executionSettings.models must list 1 to 4 { agent_alias, model_name } objects');
    }
    const settings = storedDeferredExecutionSettings({ ...input, executionModels: input.models });
    const checks: Array<[keyof DeferredExecutionSettings, string]> = [
        ['useEpic', 'a boolean'], ['autoMerge', 'a boolean'], ['epicExecution', 'sequential, parallel or graph'],
        ['maxParallel', 'an integer from 1 to 20'], ['epicAdvanceOn', 'merged or terminal'], ['epicOnComplete', 'none, review or merge'],
        ['independent', 'a boolean'], ['reviewModel', 'a model alias'], ['fixModel', 'a model alias'],
        ['runUltrafix', 'a boolean'], ['ultrafixGoal', 'a positive number'], ['ultrafixMaxCycles', 'an integer from 1 to 10'],
        ['ultrafixValidation', 'off, static or on_stall'], ['maxPlanCostUsd', 'a positive number'],
    ];
    for (const [key, expected] of checks) {
        if (input[key] !== undefined && input[key] !== null && settings?.[key] === undefined) throw invalid(`executionSettings.${key} must be ${expected}`);
    }
    for (const [key, maximum] of [['maxParallel', 20], ['ultrafixMaxCycles', 10]] as const) {
        if (!withinIntegerRange(settings![key], maximum)) throw invalid(`executionSettings.${key} must be an integer from 1 to ${maximum}`);
    }
    return settings!;
}

/** True when the value is absent or an integer from 1 to `maximum`. */
function withinIntegerRange(value: number | undefined, maximum: number): boolean {
    return value === undefined || (Number.isInteger(value) && value >= 1 && value <= maximum);
}

/**
 * Every execution-settings key of `context_config` the stored settings are written to: a supplied
 * value replaces them all, so an option it omits is cleared rather than kept from the previous value.
 */
export const EXECUTION_SETTINGS_KEYS = [
    'executionModels', 'useEpic', 'autoMerge', 'epicExecution', 'maxParallel', 'epicAdvanceOn', 'epicOnComplete',
    'reviewModel', 'fixModel', 'independent', 'runUltrafix', 'ultrafixGoal', 'ultrafixMaxCycles', 'ultrafixValidation', 'maxPlanCostUsd',
] as const;

/**
 * Every `context_config` key the deferred-generation setting owns: the setting, its requester, the
 * chain's marker and the stored execution settings.
 */
export const DEFERRED_CONFIG_KEYS: readonly string[] = [SETTING_KEY, REQUESTER_KEY, MARKER_KEY, ...EXECUTION_SETTINGS_KEYS];

/**
 * A context written from a snapshot read earlier (a generation's or a publication's completion), with
 * the deferred-generation keys taken from the context as it is now: a setting saved meanwhile (turning
 * the automation off, replacing the execution settings) and the chain's latest marker are kept, not
 * restored from the snapshot. A key absent now is absent from the result.
 */
export function withCurrentDeferredConfig(next: Config, current: unknown): Config {
    const latest = parseConfig(current);
    const merged: Config = { ...next };
    for (const key of [...DEFERRED_CONFIG_KEYS, RETIRED_TRACKING_KEY]) {
        if (Object.prototype.hasOwnProperty.call(latest, key)) merged[key] = latest[key];
        else delete merged[key];
    }
    return merged;
}

/** The execution-settings keys of `context_config` for the stored settings, with every key they omit cleared. */
function executionSettingsConfig(settings: DeferredExecutionSettings): Config {
    const { models, ...rest } = settings;
    const cleared: Config = Object.fromEntries(EXECUTION_SETTINGS_KEYS.map(key => [key, undefined]));
    return { ...cleared, ...rest, executionModels: models };
}

export interface ApplyDeferredGenerationOptions {
    /** The new setting; absent keeps the stored one (the plan's other changes are still checked against it). */
    onPrerequisitesLanded?: OnPrerequisitesLanded;
    /** Execution settings to store for `generate_and_start`. */
    executionSettings?: DeferredExecutionSettings;
    /** Who saves it; recorded when the setting or the execution settings change. */
    requestedBy: DeferredStartRequester;
    /**
     * Set for a REST requester: the stored start is the execution-queue start, which starts every issue
     * only by chaining them (an epic or auto-merge), so one of them is required.
     */
    requireChaining?: boolean;
}

/**
 * Saves the plan's `onPrerequisitesLanded` setting (and the execution settings it starts with), or,
 * with neither given, checks the plan's current prerequisites against the stored setting. Runs in
 * the caller's transaction, after the prerequisites of the same change were applied, so a change that
 * leaves a deferred plan without prerequisites is refused with it. Refused:
 * - `generate` or `generate_and_start` on a plan without prerequisites (`PLAN_DEFERRED_GENERATION_NO_PREREQUISITES`);
 * - either on a plan without a brief, or one that already has plan items (`PLAN_DEFERRED_GENERATION_NOT_DRAFT`);
 * - `generate_and_start` without stored execution settings (`PLAN_EXECUTION_SETTINGS_REQUIRED`).
 */
export async function applyPlanDeferredGeneration(trx: Knex, draftId: string, options: ApplyDeferredGenerationOptions): Promise<PlanDeferredGenerationState> {
    const row = await lockPlanRow<{ context_config?: unknown; status?: string | null; plan_json?: unknown; initial_prompt?: string | null }>(trx, draftId,
        ['context_config', 'status', 'plan_json', 'initial_prompt']);
    if (!row) throw new PlanDeferredGenerationError('PLAN_DEFERRED_GENERATION_INVALID', 'Plan not found', 404);
    const config = parseConfig(row.context_config);
    const changing = options.onPrerequisitesLanded !== undefined || options.executionSettings !== undefined;
    const next = options.onPrerequisitesLanded ?? settingOf(config);
    const updated: Config = { ...config };
    if (options.executionSettings) Object.assign(updated, executionSettingsConfig(options.executionSettings));
    for (const key of Object.keys(updated)) if (updated[key] === undefined) delete updated[key];
    if (next !== 'none') await assertDeferredGenerationAllowed(trx, draftId, { row, config, updated, next, changing, options });
    if (!changing) return readPlanDeferredGeneration(config);
    updated[SETTING_KEY] = next;
    updated[REQUESTER_KEY] = options.requestedBy;
    // Saving the setting on a plan back at draft re-arms it: an earlier chain's record no longer applies.
    if ((row.status ?? 'draft') === 'draft') delete updated[MARKER_KEY];
    if (next === 'none') delete updated[REQUESTER_KEY];
    await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(updated), updated_at: trx.fn.now() });
    return readPlanDeferredGeneration(updated);
}

type DraftForSetting = { status?: string | null; plan_json?: unknown; initial_prompt?: string | null };

/** The refusals of `applyPlanDeferredGeneration` for a setting other than `none`. */
async function assertDeferredGenerationAllowed(trx: Knex, draftId: string, { row, config, updated, next, changing, options }: {
    row: DraftForSetting; config: Config; updated: Config; next: OnPrerequisitesLanded; changing: boolean; options: ApplyDeferredGenerationOptions;
}): Promise<void> {
    if (!(await listPlanPrerequisites(draftId, { database: trx })).length) {
        throw new PlanDeferredGenerationError('PLAN_DEFERRED_GENERATION_NO_PREREQUISITES',
            `onPrerequisitesLanded "${next}" needs at least one prerequisite plan (dependsOnPlans): the plan is generated when the last one lands.`, 409);
    }
    const settingChanges = options.onPrerequisitesLanded !== undefined && options.onPrerequisitesLanded !== settingOf(config);
    if (settingChanges && !generatableDraft(row)) {
        throw new PlanDeferredGenerationError('PLAN_DEFERRED_GENERATION_NOT_DRAFT',
            `onPrerequisitesLanded "${next}" applies only to a plan with a brief and no generated items; this plan is ${row.status ?? 'draft'}.`, 409);
    }
    if (next !== 'generate_and_start') return;
    const stored = storedDeferredExecutionSettings(updated);
    if (!stored) {
        throw new PlanDeferredGenerationError('PLAN_EXECUTION_SETTINGS_REQUIRED',
            'onPrerequisitesLanded "generate_and_start" needs stored execution settings (executionSettings with at least one model).', 400);
    }
    if (options.requireChaining && changing && !stored.useEpic && !stored.autoMerge) {
        throw new PlanDeferredGenerationError('PLAN_EXECUTION_SETTINGS_REQUIRED',
            'onPrerequisitesLanded "generate_and_start" from the Planner starts every issue by chaining them: turn on useEpic or autoMerge in the execution settings.', 400);
    }
    if (changing && options.requestedBy.source === 'rest') assertRestStartable(stored);
}

/**
 * The REST start (the execution-queue route) runs an epic in sequence or as a graph; a sequential epic
 * advances as `epicAdvanceOn` says (on any terminal outcome when omitted), a graph only on merge. A policy
 * it cannot run is refused when saved rather than dropped when the plan starts.
 */
function assertRestStartable(settings: DeferredExecutionSettings): void {
    if (settings.epicExecution === 'parallel') {
        throw new PlanDeferredGenerationError('PLAN_DEFERRED_GENERATION_INVALID',
            'executionSettings.epicExecution "parallel" is not supported from the Planner or REST: use "sequential" or "graph", or save the setting through MCP.', 400);
    }
    if (settings.epicExecution === 'graph' && settings.epicAdvanceOn === 'terminal') {
        throw new PlanDeferredGenerationError('PLAN_DEFERRED_GENERATION_INVALID',
            'executionSettings.epicAdvanceOn "terminal" is not supported with epicExecution "graph", which advances only on merge: omit it or use "merged".', 400);
    }
}

/** A plan that can still be generated: it has a brief, no items, and is at draft. */
function generatableDraft(row: DraftForSetting): boolean {
    return Boolean(String(row.initial_prompt ?? '').trim()) && !hasPlanItems(row.plan_json) && (row.status ?? 'draft') === 'draft';
}

export function hasPlanItems(raw: unknown): boolean {
    if (!raw) return false;
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
        return Array.isArray(parsed) && parsed.length > 0;
    } catch {
        return false;
    }
}

