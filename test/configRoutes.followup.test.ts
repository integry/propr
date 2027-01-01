import { test, describe, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert';
import * as configManager from '@propr/core';
import { applyAgentsUpdate, createAgentsRoutes } from '../packages/api/routes/configRoutesAgents.ts';
import { normalizeAgentsConfig, resolveConfigStore, withConfigLock } from '../packages/api/routes/configHelpers.ts';
import { queueResummarizationForAllRepos } from '../packages/api/routes/indexingQueueHelpers.ts';
import { createConfigRoutes } from '../packages/api/routes/configRoutes.ts';
import { prepareAgentsUpdate } from '../packages/api/routes/configRoutesAgentsPreparation.ts';
import { saveSettingsWithRollback } from '../packages/api/routes/configRoutesSettings.ts';
import { appendClaudeUserMessageEvents, parseClaudeOutputToConversationResult, parseCodexOutputToConversationResult } from '../packages/api/routes/liveDetailsCodexParser.ts';
import { parseOpenCodeOutputToConversationResult } from '../packages/api/routes/liveDetailsOpenCodeParser.ts';
import {
    detectStoredOutputFormat,
    findLatestHistoryEntryWithSessionId,
    parseStoredOutputContent,
} from '../packages/api/routes/liveDetailsRoutes.ts';
import { parseRedisOutput } from '../packages/api/services/redisOutputParser.ts';

/** No stored watchdog or network overrides: the environment defaults (unset here) apply. */
const DEFAULT_WATCHDOG_SETTINGS_RESPONSE = {
    planner_peer_review_enabled: false,
    planner_peer_review_models: [],
    planner_peer_review_panel_size: 2,
    planner_peer_review_max_cycles: 1,
    // Token-outlier alert settings are returned with their defaults when unset.
    ...configManager.DEFAULT_TOKEN_OUTLIER_SETTINGS,
    agent_stall_timeout_ms: null,
    agent_tool_stall_timeout_ms: null,
    agent_degenerate_output_limit: null,
    agent_watchdog_defaults: { agent_stall_timeout_ms: 600_000, agent_tool_stall_timeout_ms: 1_800_000, agent_degenerate_output_limit: 50 },
    agent_watchdog_effective: { agent_stall_timeout_ms: 600_000, agent_tool_stall_timeout_ms: 1_800_000, agent_degenerate_output_limit: 50 },
    // No stored network overrides: the default open policy applies.
    agent_network_mode: null,
    agent_network_mode_enforced: null,
    agent_network_allow: null,
    agent_network_ignore_repository_allow: null,
    agent_network_defaults: { agent_network_mode: 'open', agent_network_mode_enforced: false, agent_network_allow: [], agent_network_ignore_repository_allow: false },
    agent_network_effective: { agent_network_mode: 'open', agent_network_mode_enforced: false, agent_network_allow: [], agent_network_ignore_repository_allow: false },
};

after(async () => {
    await configManager.closeConnection();
});

describe('config route follow-up helpers', () => {
    let currentSettings: Record<string, unknown>;
    let currentAgents: Array<Record<string, unknown>>;
    let currentAutoFollowup = 4;
    let currentAutoResolveMergeConflicts = false;
    let currentDashboardSummaryEnabled = true;
    let currentFollowupRequiresAssignment = false;
    let currentReviewStatusCheckEnabled: boolean | undefined;
    let currentPrReviewModel = '';
    let currentUltrafixRatingGoal = 7;
    let currentUltrafixMaxCycles = 5;
    let currentUltrafixPauseSeconds = 60;
    let failAutoFollowupSave = false;
    let configWriteFailure: ((key: string, value: unknown) => Error | null) | null;

    function createTestDatabase() {
        return {
            transaction: async () => {
                let stagedSettings = structuredClone(currentSettings);
                let stagedAgents = structuredClone(currentAgents);
                let stagedAutoFollowup = currentAutoFollowup;
                let stagedAutoResolve = currentAutoResolveMergeConflicts;
                let stagedDashboardSummary = currentDashboardSummaryEnabled;
                let stagedFollowupRequiresAssignment = currentFollowupRequiresAssignment;
                let stagedReviewStatus = currentReviewStatusCheckEnabled;
                let stagedPrReviewModel = currentPrReviewModel;
                let stagedUltrafixGoal = currentUltrafixRatingGoal;
                let stagedUltrafixCycles = currentUltrafixMaxCycles;
                let stagedUltrafixPause = currentUltrafixPauseSeconds;
                const trx = Object.assign(
                    ((_table: string) => ({
                        insert: (row: { key: string; value: string }) => ({
                            onConflict: () => ({
                                merge: async () => {
                                    const value = JSON.parse(row.value) as unknown;
                                    const failure = configWriteFailure?.(row.key, value);
                                    if (failure) throw failure;
                                    if (row.key === 'settings') stagedSettings = value as Record<string, unknown>;
                                    else if (row.key === 'agents') stagedAgents = value as Array<Record<string, unknown>>;
                                    else if (row.key === 'auto_followup_score_threshold') stagedAutoFollowup = value as number;
                                    else if (row.key === 'auto_resolve_merge_conflicts') stagedAutoResolve = value as boolean;
                                    else if (row.key === 'dashboard_summary_enabled') stagedDashboardSummary = value as boolean;
                                                    else if (row.key === 'followup_requires_assignment') stagedFollowupRequiresAssignment = value as boolean;
                                    else if (row.key === 'review_status_check_enabled') stagedReviewStatus = value as boolean;
                                    else if (row.key === 'pr_review_model') stagedPrReviewModel = value as string;
                                    else if (row.key === 'ultrafix_rating_goal') stagedUltrafixGoal = value as number;
                                    else if (row.key === 'ultrafix_max_cycles') stagedUltrafixCycles = value as number;
                                    else if (row.key === 'ultrafix_pause_seconds') stagedUltrafixPause = value as number;
                                },
                            }),
                        }),
                    })) as never,
                    {
                        commit: async () => {
                            currentSettings = stagedSettings;
                            currentAgents = stagedAgents;
                            currentAutoFollowup = stagedAutoFollowup;
                            currentAutoResolveMergeConflicts = stagedAutoResolve;
                            currentDashboardSummaryEnabled = stagedDashboardSummary;
                            currentFollowupRequiresAssignment = stagedFollowupRequiresAssignment;
                            currentReviewStatusCheckEnabled = stagedReviewStatus;
                            currentPrReviewModel = stagedPrReviewModel;
                            currentUltrafixRatingGoal = stagedUltrafixGoal;
                            currentUltrafixMaxCycles = stagedUltrafixCycles;
                            currentUltrafixPauseSeconds = stagedUltrafixPause;
                        },
                        rollback: async () => {},
                    },
                );
                return trx;
            },
        };
    }

    beforeEach(() => {
        currentSettings = { default_agent_alias: 'old-default', worker_concurrency: 5, keep: 'unchanged' };
        currentAgents = [
            {
                id: 'old-agent',
                alias: 'old-default',
                type: 'claude',
                enabled: true,
                dockerImage: 'old:image',
                configPath: '/tmp/claude',
                supportedModels: [],
            },
        ];
        currentAutoFollowup = 4;
        currentAutoResolveMergeConflicts = false;
        currentDashboardSummaryEnabled = true;
        currentFollowupRequiresAssignment = false;
        currentReviewStatusCheckEnabled = undefined;
        currentPrReviewModel = '';
        currentUltrafixRatingGoal = 7;
        currentUltrafixMaxCycles = 5;
        currentUltrafixPauseSeconds = 60;
        failAutoFollowupSave = false;
        configWriteFailure = null;
    });

    test('plugin admission policy validates all fields before committing settings or publishing an update', async () => {
        let notifications = 0;
        const configStore = { loadSettings: async () => currentSettings, handleSettingsSaveSideEffects: () => {} };
        const save = (settings: Record<string, unknown>) => saveSettingsWithRollback({ settings, configStore,
            database: createTestDatabase(), publishConfigUpdate: async () => { notifications++; } });
        for (const invalid of [0, -1, 17, 1.5, '8', null, [], true]) {
            assert.equal((await save({ plugin_outbound_endpoint_limit: invalid, plugin_chat_destination_limit: 64 })).status, 400);
        }
        assert.equal((await save({ plugin_chat_destination_limit: 65 })).status, 400);
        assert.equal(notifications, 0);
        const result = await save({ plugin_outbound_endpoint_limit: 16, plugin_chat_destination_limit: 64 });
        assert.equal(result.status, 200);
        assert.equal(notifications, 1);
    });

    test('plan peer review settings persist together and reject invalid updates', async () => {
        const settings = { planner_peer_review_enabled: true, planner_peer_review_models: ['agent:model'],
            planner_peer_review_panel_size: 5, planner_peer_review_max_cycles: 3 };
        const save = (values: Record<string, unknown>) => saveSettingsWithRollback({
            settings: values, configStore: { loadSettings: async () => currentSettings, handleSettingsSaveSideEffects: () => {} },
            database: createTestDatabase(), publishConfigUpdate: async () => {},
        });
        assert.equal((await save(settings)).status, 200);
        for (const [name, value] of Object.entries(settings)) assert.deepEqual(currentSettings[name], value);
        for (const invalid of [{ planner_peer_review_enabled: 1 }, { planner_peer_review_panel_size: 0 },
            { planner_peer_review_panel_size: 1.5 }, { planner_peer_review_panel_size: 6 }, { planner_peer_review_max_cycles: 4 },
            { planner_peer_review_max_cycles: 0 }, { planner_peer_review_models: [''] }]) {
            assert.equal((await save(invalid)).status, 400);
        }
        for (const [name, value] of Object.entries(settings)) assert.deepEqual(currentSettings[name], value);
    });

    test('dashboard summary setting persists atomically and rejects non-booleans', async () => {
        const configStore = {
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
        };
        const save = (value: unknown) => saveSettingsWithRollback({
            settings: { dashboard_summary_enabled: value }, configStore,
            database: createTestDatabase(), publishConfigUpdate: async () => {},
        });
        assert.strictEqual((await save(false)).status, 200);
        assert.strictEqual(currentDashboardSummaryEnabled, false);
        assert.strictEqual((await save('true')).status, 400);
        assert.strictEqual(currentDashboardSummaryEnabled, false);
        assert.strictEqual((await save(true)).status, 200);
        assert.strictEqual(currentDashboardSummaryEnabled, true);
        assert.strictEqual(currentSettings.keep, 'unchanged');
    });

    test('follow-up requires assignment setting persists atomically and rejects non-booleans', async () => {
        const configStore = {
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
        };
        const save = (value: unknown) => saveSettingsWithRollback({
            settings: { followup_requires_assignment: value }, configStore,
            database: createTestDatabase(), publishConfigUpdate: async () => {},
        });
        assert.strictEqual((await save(true)).status, 200);
        assert.strictEqual(currentFollowupRequiresAssignment, true);
        for (const invalid of ['true', 1, null]) {
            const result = await save(invalid);
            assert.strictEqual(result.status, 400);
            assert.deepStrictEqual(result.body, { error: 'followup_requires_assignment must be a boolean' });
            assert.strictEqual(currentFollowupRequiresAssignment, true);
        }
        assert.strictEqual((await save(false)).status, 200);
        assert.strictEqual(currentFollowupRequiresAssignment, false);
        assert.strictEqual(currentSettings.followup_requires_assignment, undefined);
        assert.strictEqual(currentSettings.keep, 'unchanged');
    });

    test('review status publication setting persists atomically and rejects non-booleans', async () => {
        const configStore = {
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
        };
        const save = (value: unknown) => saveSettingsWithRollback({
            settings: { review_status_check_enabled: value }, configStore,
            database: createTestDatabase(), publishConfigUpdate: async () => {},
        });
        assert.strictEqual((await save(false)).status, 200);
        assert.strictEqual(currentReviewStatusCheckEnabled, false);
        const invalid = await save('false');
        assert.strictEqual(invalid.status, 400);
        assert.deepStrictEqual(invalid.body, { error: 'review_status_check_enabled must be a boolean' });
        assert.strictEqual(currentReviewStatusCheckEnabled, false);
        assert.strictEqual((await save(true)).status, 200);
        assert.strictEqual(currentReviewStatusCheckEnabled, true);
        assert.strictEqual(currentSettings.review_status_check_enabled, undefined);
    });

    test('getSettings projects review status publication as on unless turned off', async () => {
        const project = async (stored: unknown) => {
            const routes = createConfigRoutes({
                redisClient: {} as never,
                configStore: {
                    loadSettings: async () => ({}),
                    loadModelReasoningLevel: async () => '',
                    loadAutoFollowupScoreThreshold: async () => 4,
                    loadAutoResolveMergeConflicts: async () => false,
                    getConfig: async <T,>(key: string, fallback: T) => (key === 'review_status_check_enabled' && stored !== undefined ? stored as T : fallback),
                    loadPrReviewModel: async () => '',
                    loadUltrafixRatingGoal: async () => 7,
                    loadUltrafixMaxCycles: async () => 5,
                    loadUltrafixPauseSeconds: async () => 60,
                    loadDefaultMaxCostUsd: async () => 0,
                    loadPlanUnattendedMaxIssues: async () => 25,
                    loadDefaultMaxPlanCostUsd: async () => 0,
                    loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
                },
            });
            const res = {
                body: undefined as Record<string, unknown> | undefined,
                json(payload: Record<string, unknown>) { this.body = payload; return this; },
                status(_code: number) { return this; },
            };
            await routes.getSettings({} as never, res as never);
            return res.body?.review_status_check_enabled;
        };
        assert.strictEqual(await project(undefined), true);
        assert.strictEqual(await project(false), false);
        assert.strictEqual(await project(true), true);
        assert.strictEqual(await project('garbage'), true);
    });

    test('plan dependency link read-back is validated as a boolean and projected as on unless turned off', async () => {
        const { extractSettingSaves } = await import('../packages/api/routes/configSettings.ts');
        const saves = await extractSettingSaves({ plan_dependency_links_readback: false });
        assert.deepStrictEqual(saves.saves.map(save => save.name), ['plan_dependency_links_readback']);
        assert.deepStrictEqual((await extractSettingSaves({ plan_dependency_links_readback: 'no' })).error, 'plan_dependency_links_readback must be a boolean');
        const project = async (stored: unknown) => {
            const routes = createConfigRoutes({
                redisClient: {} as never,
                configStore: {
                    loadSettings: async () => ({}),
                    loadModelReasoningLevel: async () => '',
                    loadAutoFollowupScoreThreshold: async () => 4,
                    loadAutoResolveMergeConflicts: async () => false,
                    getConfig: async <T,>(key: string, fallback: T) => (key === 'plan_dependency_links_readback' && stored !== undefined ? stored as T : fallback),
                    loadPrReviewModel: async () => '',
                    loadUltrafixRatingGoal: async () => 7,
                    loadUltrafixMaxCycles: async () => 5,
                    loadUltrafixPauseSeconds: async () => 60,
                    loadDefaultMaxCostUsd: async () => 0,
                    loadPlanUnattendedMaxIssues: async () => 25,
                    loadDefaultMaxPlanCostUsd: async () => 0,
                    loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
                },
            });
            const res = {
                body: undefined as Record<string, unknown> | undefined,
                json(payload: Record<string, unknown>) { this.body = payload; return this; },
                status(_code: number) { return this; },
            };
            await routes.getSettings({} as never, res as never);
            return res.body?.plan_dependency_links_readback;
        };
        assert.strictEqual(await project(undefined), true);
        assert.strictEqual(await project(false), false);
        assert.strictEqual(await project(true), true);
    });

    test('epic tracking issue setting is validated as a boolean and projected as off unless turned on', async () => {
        const { extractSettingSaves } = await import('../packages/api/routes/configSettings.ts');
        const saves = await extractSettingSaves({ epic_tracking_issue_enabled: true });
        assert.deepStrictEqual(saves.saves.map(save => save.name), ['epic_tracking_issue_enabled']);
        assert.deepStrictEqual((await extractSettingSaves({ epic_tracking_issue_enabled: 'yes' })).error, 'epic_tracking_issue_enabled must be a boolean');
        const project = async (stored: unknown) => {
            const routes = createConfigRoutes({
                redisClient: {} as never,
                configStore: {
                    loadSettings: async () => ({}),
                    loadModelReasoningLevel: async () => '',
                    loadAutoFollowupScoreThreshold: async () => 4,
                    loadAutoResolveMergeConflicts: async () => false,
                    getConfig: async <T,>(key: string, fallback: T) => (key === 'epic_tracking_issue_enabled' && stored !== undefined ? stored as T : fallback),
                    loadPrReviewModel: async () => '',
                    loadUltrafixRatingGoal: async () => 7,
                    loadUltrafixMaxCycles: async () => 5,
                    loadUltrafixPauseSeconds: async () => 60,
                    loadDefaultMaxCostUsd: async () => 0,
                    loadPlanUnattendedMaxIssues: async () => 25,
                    loadDefaultMaxPlanCostUsd: async () => 0,
                    loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
                },
            });
            const res = {
                body: undefined as Record<string, unknown> | undefined,
                json(payload: Record<string, unknown>) { this.body = payload; return this; },
                status(_code: number) { return this; },
            };
            await routes.getSettings({} as never, res as never);
            return res.body?.epic_tracking_issue_enabled;
        };
        assert.strictEqual(await project(undefined), false);
        assert.strictEqual(await project(true), true);
        assert.strictEqual(await project(false), false);
        assert.strictEqual(await project('garbage'), false);
    });

    test('getSettings projects follow-up requires assignment as a boolean', async () => {
        const project = async (stored: unknown) => {
            const routes = createConfigRoutes({
                redisClient: {} as never,
                configStore: {
                    loadSettings: async () => ({}),
                    loadModelReasoningLevel: async () => '',
                    loadAutoFollowupScoreThreshold: async () => 4,
                    loadAutoResolveMergeConflicts: async () => false,
                    getConfig: async <T,>(key: string, fallback: T) => (key === 'followup_requires_assignment' && stored !== undefined ? stored as T : fallback),
                    loadPrReviewModel: async () => '',
                    loadUltrafixRatingGoal: async () => 7,
                    loadUltrafixMaxCycles: async () => 5,
                    loadUltrafixPauseSeconds: async () => 60,
                    loadDefaultMaxCostUsd: async () => 0,
                    loadPlanUnattendedMaxIssues: async () => 25,
                    loadDefaultMaxPlanCostUsd: async () => 0,
                    loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
                },
            });
            const res = {
                body: undefined as Record<string, unknown> | undefined,
                json(payload: Record<string, unknown>) { this.body = payload; return this; },
                status(_code: number) { return this; },
            };
            await routes.getSettings({} as never, res as never);
            return res.body?.followup_requires_assignment;
        };
        assert.strictEqual(await project(undefined), false);
        assert.strictEqual(await project(true), true);
        assert.strictEqual(await project('"true"'), true);
        assert.strictEqual(await project('garbage'), false);
        assert.strictEqual(await project(null), false);
    });

    test('resolveConfigStore preserves the production namespace when no overrides are injected', () => {
        assert.strictEqual(resolveConfigStore(), configManager);
        assert.notStrictEqual(resolveConfigStore({}), configManager);
    });

    test('applyAgentsUpdate reapplies the new default alias to the live registry', async () => {
        const registry = {
            refresh: mock.fn(async () => {}),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
            saveAgents: async (agents: never[]) => {
                currentAgents = agents as Array<Record<string, unknown>>;
                return true;
            },
            saveSettings: async (settings: Record<string, unknown>) => {
                currentSettings = { ...currentSettings, ...settings };
                return true;
            },
        };
        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            username: 'alice',
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 200);
        assert.strictEqual(currentSettings.default_agent_alias, 'new-default');
        assert.strictEqual(registry.refresh.mock.calls.length, 1);
        assert.strictEqual(registry.setDefaultAgentAlias.mock.calls.length, 1);
        assert.strictEqual(registry.setDefaultAgentAlias.mock.calls[0].arguments[0], 'new-default');
    });

    test('saveSettingsWithRollback restores earlier writes when a later save fails', async () => {
        const published: string[] = [];
        const configStore = {
            saveSettings: async (settings: Record<string, unknown>) => {
                currentSettings = { ...currentSettings, ...settings };
                return true;
            },
            saveConfig: async (key: string, value: unknown) => {
                if (key === 'settings') {
                    currentSettings = value as Record<string, unknown>;
                }
                return true;
            },
            handleSettingsSaveSideEffects: () => {},
            loadSettings: async () => ({ ...currentSettings }),
            loadAutoFollowupScoreThreshold: async () => currentAutoFollowup,
            saveAutoFollowupScoreThreshold: async (value: number) => {
                if (failAutoFollowupSave) {
                    throw new Error('save failed');
                }
                currentAutoFollowup = value;
                return true;
            },
            loadAutoResolveMergeConflicts: async () => currentAutoResolveMergeConflicts,
            saveAutoResolveMergeConflicts: async (value: boolean) => {
                currentAutoResolveMergeConflicts = value;
                return true;
            },
            loadPrReviewModel: async () => currentPrReviewModel,
            savePrReviewModel: async (value: string) => {
                currentPrReviewModel = value;
                return true;
            },
            loadUltrafixRatingGoal: async () => currentUltrafixRatingGoal,
            saveUltrafixRatingGoal: async (value: number) => {
                currentUltrafixRatingGoal = value;
                return true;
            },
            loadUltrafixMaxCycles: async () => currentUltrafixMaxCycles,
            saveUltrafixMaxCycles: async (value: number) => {
                currentUltrafixMaxCycles = value;
                return true;
            },
            loadUltrafixPauseSeconds: async () => currentUltrafixPauseSeconds,
            saveUltrafixPauseSeconds: async (value: number) => {
                currentUltrafixPauseSeconds = value;
                return true;
            },
        };

        failAutoFollowupSave = true;
        configWriteFailure = key => key === 'auto_followup_score_threshold' && failAutoFollowupSave
            ? new Error('save failed')
            : null;

        const result = await saveSettingsWithRollback({
            settings: {
                worker_concurrency: 9,
                keep: 'updated',
                auto_followup_score_threshold: 6,
            },
            publishConfigUpdate: async (subtype: string) => {
                published.push(subtype);
            },
            configStore,
            database: createTestDatabase(),
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(currentSettings, {
            default_agent_alias: 'old-default',
            worker_concurrency: 5,
            keep: 'unchanged',
        });
        assert.deepStrictEqual(result.body, {
            error: 'Failed to save "auto_followup_score_threshold". No settings were committed. Please retry or check system logs.',
        });
        assert.deepStrictEqual(published, []);
    });

    test('saveSettingsWithRollback accepts mixed general and ultrafix settings payloads', async () => {
        const configStore = {
            saveSettings: async (settings: Record<string, unknown>) => {
                currentSettings = { ...currentSettings, ...settings };
                return true;
            },
            saveConfig: async (_key: string, _value: unknown) => true,
            handleSettingsSaveSideEffects: () => {},
            loadSettings: async () => ({ ...currentSettings }),
            loadAutoFollowupScoreThreshold: async () => currentAutoFollowup,
            saveAutoFollowupScoreThreshold: async (value: number) => {
                currentAutoFollowup = value;
                return true;
            },
            loadAutoResolveMergeConflicts: async () => currentAutoResolveMergeConflicts,
            saveAutoResolveMergeConflicts: async (value: boolean) => {
                currentAutoResolveMergeConflicts = value;
                return true;
            },
            loadPrReviewModel: async () => currentPrReviewModel,
            savePrReviewModel: async (value: string) => {
                currentPrReviewModel = value;
                return true;
            },
            loadUltrafixRatingGoal: async () => currentUltrafixRatingGoal,
            saveUltrafixRatingGoal: async (value: number) => {
                currentUltrafixRatingGoal = value;
                return true;
            },
            loadUltrafixMaxCycles: async () => currentUltrafixMaxCycles,
            saveUltrafixMaxCycles: async (value: number) => {
                currentUltrafixMaxCycles = value;
                return true;
            },
            loadUltrafixPauseSeconds: async () => currentUltrafixPauseSeconds,
            saveUltrafixPauseSeconds: async (value: number) => {
                currentUltrafixPauseSeconds = value;
                return true;
            },
        };

        const result = await saveSettingsWithRollback({
            settings: {
                worker_concurrency: 11,
                planner_generation_model: 'gpt-test',
                ultrafix_rating_goal: '8',
                ultrafix_pause_seconds: 0,
            },
            publishConfigUpdate: async () => {},
            configStore,
            database: createTestDatabase(),
        });

        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(currentSettings, {
            default_agent_alias: 'old-default',
            worker_concurrency: 11,
            keep: 'unchanged',
            planner_generation_model: 'gpt-test',
        });
        assert.strictEqual(currentUltrafixRatingGoal, 8);
        assert.strictEqual(currentUltrafixPauseSeconds, 0);
        assert.deepStrictEqual(result.body, {
            success: true,
            settings: {
                worker_concurrency: 11,
                planner_generation_model: 'gpt-test',
                ultrafix_rating_goal: 8,
                ultrafix_pause_seconds: 0,
            },
        });
    });

    test('withConfigLock stops protected work after lock loss is detected', async () => {
        const redisState = new Map<string, string>();
        const redisClient = {
            set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                if (opts.NX && redisState.has(key)) return null;
                redisState.set(key, value);
                return 'OK';
            }),
            del: mock.fn(async (key: string) => {
                redisState.delete(key);
                return 1;
            }),
            eval: mock.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
                const [key] = options.keys;
                const [lockValue, timeoutSeconds] = options.arguments;
                if (timeoutSeconds === undefined) {
                    if (redisState.get(key) === lockValue) {
                        redisState.delete(key);
                        return 1;
                    }
                    return 0;
                }
                return redisState.get(key) === lockValue ? 1 : 0;
            }),
        };

        const writes: string[] = [];
        const result = await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async lock => {
                await lock.assertLockHeld();
                writes.push('before-loss');
                redisState.set('config:test:lock', 'someone-else');
                await assert.rejects(() => lock.assertLockHeld(), /ownership lost/);
                return { status: 200, body: { success: true } };
            },
        );

        assert.deepStrictEqual(writes, ['before-loss']);
        assert.strictEqual(result.status, 409);
        assert.deepStrictEqual(result.body, {
            error: 'Configuration update lock was lost before the operation completed. Verify the current configuration before retrying.',
            lock_lost: true,
        });
        assert.strictEqual(redisState.get('config:test:lock'), 'someone-else');
    });

    test('withConfigLock fails closed when atomic renew scripting is unavailable', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
            get: mock.fn(async () => 'lock-owner'),
            del: mock.fn(async () => 1),
        };

        const result = await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async lock => {
                await assert.rejects(() => lock.assertLockHeld(), /renewal failed/);
                return { status: 200, body: { success: true } };
            },
        );

        assert.strictEqual(result.status, 409);
        assert.deepStrictEqual(result.body, {
            error: 'Configuration update lock renewal failed before the operation completed. Verify the current configuration before retrying.',
            lock_lost: true,
        });
    });

    test('applyAgentsUpdate reports out-of-sync state when registry refresh and rollback both fail', async () => {
        const registry = {
            refresh: mock.fn(async () => {
                throw new Error('refresh failed');
            }),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
            saveAgents: mock.fn(async (agents: never[]) => {
                currentAgents = agents as Array<Record<string, unknown>>;
                if ((agents as Array<Record<string, unknown>>)[0]?.alias === 'old-default') {
                    throw new Error('rollback save failed');
                }
                return true;
            }),
            saveSettings: async (settings: Record<string, unknown>) => {
                currentSettings = { ...currentSettings, ...settings };
                return true;
            },
        };
        configWriteFailure = (key, value) => key === 'agents'
            && (value as Array<Record<string, unknown>>)[0]?.alias === 'old-default'
            ? new Error('rollback save failed')
            : null;

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(result.body, {
            error: 'Failed to apply committed agent configuration to the live registry, and automatic rollback did not complete. Persisted config may be out of sync with the live registry.',
            out_of_sync: true,
        });
    });

    test('applyAgentsUpdate leaves no partial state when the atomic settings write fails', async () => {
        const registry = {
            refresh: mock.fn(async () => {}),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        let saveSettingsCalls = 0;
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
            saveAgents: async (agents: never[]) => {
                currentAgents = agents as Array<Record<string, unknown>>;
                return true;
            },
            saveSettings: async (settings: Record<string, unknown>) => {
                saveSettingsCalls += 1;
                if (saveSettingsCalls === 1) {
                    currentSettings = { ...currentSettings, ...settings };
                    throw new Error('settings save failed');
                }
                currentSettings = { ...currentSettings, ...settings };
                return true;
            },
        };

        configWriteFailure = key => key === 'settings' ? new Error('settings save failed') : null;
        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(result.body, {
            error: 'Failed to persist agent configuration. No changes were committed. Please retry or check system logs.',
        });
        assert.deepStrictEqual(currentAgents, [
            {
                id: 'old-agent',
                alias: 'old-default',
                type: 'claude',
                enabled: true,
                dockerImage: 'old:image',
                configPath: '/tmp/claude',
                supportedModels: [],
            },
        ]);
        assert.strictEqual(currentSettings.default_agent_alias, 'old-default');
    });

    test('applyAgentsUpdate rolls persisted config back when registry refresh fails', async () => {
        let refreshCalls = 0;
        const registry = {
            refresh: mock.fn(async () => {
                refreshCalls += 1;
                if (refreshCalls === 1) {
                    throw new Error('refresh failed');
                }
            }),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
            saveAgents: async (agents: never[]) => {
                currentAgents = agents as Array<Record<string, unknown>>;
                return true;
            },
            saveSettings: async (settings: Record<string, unknown>) => {
                currentSettings = { ...currentSettings, ...settings };
                return true;
            },
        };

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(currentAgents, [
            {
                id: 'old-agent',
                alias: 'old-default',
                type: 'claude',
                enabled: true,
                dockerImage: 'old:image',
                configPath: '/tmp/claude',
                supportedModels: [],
            },
        ]);
        assert.strictEqual(currentSettings.default_agent_alias, 'old-default');
        assert.strictEqual(registry.refresh.mock.calls.length, 2);
        assert.strictEqual(registry.setDefaultAgentAlias.mock.calls[0].arguments[0], 'old-default');
    });

    test('applyAgentsUpdate awaits async side effect failures before reporting rollback status', async () => {
        let sideEffectCalls = 0;
        const registry = {
            refresh: mock.fn(async () => {}),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: async () => {
                sideEffectCalls += 1;
                if (sideEffectCalls === 1) {
                    throw new Error('async side effect failed');
                }
            },
        };

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(result.body, {
            error: 'Failed to apply agent configuration to the live registry',
        });
        assert.strictEqual(sideEffectCalls, 2);
        assert.deepStrictEqual(currentAgents, [
            {
                id: 'old-agent',
                alias: 'old-default',
                type: 'claude',
                enabled: true,
                dockerImage: 'old:image',
                configPath: '/tmp/claude',
                supportedModels: [],
            },
        ]);
        assert.strictEqual(currentSettings.default_agent_alias, 'old-default');
    });

    test('applyAgentsUpdate treats async rollback side effect failures as rollback failures', async () => {
        const registry = {
            refresh: mock.fn(async () => {
                throw new Error('refresh failed');
            }),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: async () => {
                throw new Error('async rollback side effect failed');
            },
        };

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(result.body, {
            error: 'Failed to apply committed agent configuration to the live registry, and automatic rollback did not complete. Persisted config may be out of sync with the live registry.',
            out_of_sync: true,
        });
    });

    test('saveSettingsWithRollback rejects array payloads', async () => {
        const result = await saveSettingsWithRollback({
            settings: [] as unknown as Record<string, unknown>,
            publishConfigUpdate: async () => {},
        });

        assert.strictEqual(result.status, 400);
        assert.deepStrictEqual(result.body, {
            error: 'settings object is required',
        });
    });

    test('postAgents rejects invalid payloads before acquiring the shared settings lock', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({ body: { agents: 'bad-payload' } } as never, res as never);

        assert.strictEqual(res.statusCode, 400);
        assert.deepStrictEqual(res.body, { error: 'agents must be an array' });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
    });

    test('postAgents rejects requests with a missing agents array before acquiring the shared settings lock', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({ body: {} } as never, res as never);

        assert.strictEqual(res.statusCode, 400);
        assert.deepStrictEqual(res.body, { error: 'agents must be an array' });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
    });

    test('postAgents rejects null agent entries with a 400 before acquiring the shared settings lock', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({ body: { agents: [null] } } as never, res as never);

        assert.strictEqual(res.statusCode, 400);
        assert.deepStrictEqual(res.body, { error: 'Each agent must be an object' });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
    });

    test('postAgents rejects agents with missing or non-string aliases with a 400 before acquiring the shared settings lock', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({
            body: {
                agents: [
                    {
                        id: 'broken-agent',
                        type: 'claude',
                        enabled: true,
                        configPath: '/tmp/claude',
                        supportedModels: [],
                    },
                ],
            },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 400);
        assert.deepStrictEqual(res.body, { error: "Agent 'broken-agent' missing required 'alias' field" });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);

        await routes.postAgents({
            body: {
                agents: [
                    {
                        id: 'broken-agent',
                        alias: 123,
                        type: 'claude',
                        enabled: true,
                        configPath: '/tmp/claude',
                        supportedModels: [],
                    },
                ],
            },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 400);
        assert.deepStrictEqual(res.body, { error: "Agent 'broken-agent' missing required 'alias' field" });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
    });

    test('postAgents resolves agent versions before acquiring the shared settings lock', async () => {
        let lockAcquired = false;
        const redisClient = {
            set: mock.fn(async () => {
                lockAcquired = true;
                return 'OK';
            }),
            eval: mock.fn(async () => 1),
        };
        const resolveVersionMock = mock.fn(async () => {
            assert.strictEqual(lockAcquired, false);
            return '1.2.3';
        });

        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            preparationDeps: { resolveVersion: resolveVersionMock },
            applyAgentsUpdateFn: async params => ({
                status: 200,
                body: { success: true, agents: params.processedAgents ?? params.agents },
            }),
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({
            body: {
                agents: [
                    {
                        id: 'new-agent',
                        alias: 'new-default',
                        type: 'claude',
                        enabled: true,
                        dockerImage: 'new:image',
                        configPath: '/tmp/claude',
                        supportedModels: [],
                        cliVersionType: 'default',
                    },
                ],
            },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(resolveVersionMock.mock.calls.length, 1);
    });

    test('postAgents reports transient version resolution failures as server errors', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const resolveVersionMock = mock.fn(async () => {
            throw new Error('network timeout');
        });

        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            preparationDeps: { resolveVersion: resolveVersionMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({
            body: {
                agents: [
                    {
                        id: 'new-agent',
                        alias: 'new-default',
                        type: 'claude',
                        enabled: true,
                        dockerImage: 'new:image',
                        configPath: '/tmp/claude',
                        supportedModels: [],
                        cliVersionType: 'default',
                    },
                ],
            },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 502);
        assert.deepStrictEqual(res.body, {
            code: 'AGENT_VERSION_LOOKUP_UNAVAILABLE',
            error: "Failed to resolve version for agent 'new-default': Agent version lookup is temporarily unavailable",
        });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
        assert.strictEqual(resolveVersionMock.mock.calls.length, 1);
    });

    test('prepareAgentsUpdate does not resolve versions for disabled agents', async () => {
        const resolveVersionMock = mock.fn(async () => {
            throw new Error('registry unavailable');
        });
        const result = await prepareAgentsUpdate([
            {
                id: 'disabled-agent',
                alias: 'disabled-custom',
                type: 'claude',
                enabled: false,
                dockerImage: 'old:image',
                configPath: '/tmp/claude-disabled',
                supportedModels: [],
                cliVersionType: 'custom',
                cliVersion: 'github:example/claude-fork',
                cliVersionResolved: 'github:example/claude-fork#resolved',
            },
        ], {
            resolveVersion: resolveVersionMock,
            computeContentHash: () => 'content-hash',
            generateAgentBundleImageTag: () => 'propr/agent:test',
        });

        assert.strictEqual(result.error, undefined);
        assert.strictEqual(resolveVersionMock.mock.calls.length, 0);
        assert.strictEqual(result.processedAgents?.[0].cliVersionResolved, 'github:example/claude-fork#resolved');
    });

    test('prepareAgentsUpdate does not mislabel local TypeErrors as registry outages', async () => {
        const result = await prepareAgentsUpdate([
            {
                id: 'new-agent',
                alias: 'new-default',
                type: 'claude',
                enabled: true,
                dockerImage: 'new:image',
                configPath: '/tmp/claude',
                supportedModels: [],
                cliVersionType: 'default',
            },
        ], {
            resolveVersion: async () => {
                throw new TypeError('Cannot read properties of undefined');
            },
            computeContentHash: () => 'content-hash',
            generateAgentBundleImageTag: () => 'propr/agent:test',
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(result.error, "Failed to resolve version for agent 'new-default': Agent version resolution failed");
    });

    test('postAgents reports internal agent image derivation failures as server errors', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const computeContentHashMock = mock.fn(() => {
            throw new Error('hash generation failed');
        });

        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            preparationDeps: { computeContentHash: computeContentHashMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({
            body: {
                agents: [
                    {
                        id: 'new-agent',
                        alias: 'new-default',
                        type: 'claude',
                        enabled: true,
                        configPath: '/tmp/claude',
                        supportedModels: [],
                        cliVersionType: 'default',
                    },
                ],
            },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(res.body, {
            error: 'Failed to derive managed agent image',
        });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
    });

    test('postAgents rejects malformed cliVersion fields before version resolution or lock acquisition', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const resolveVersionMock = mock.fn(async () => '1.2.3');
        const routes = createAgentsRoutes({
            redisClient: redisClient as never,
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            preparationDeps: { resolveVersion: resolveVersionMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postAgents({
            body: {
                agents: [
                    {
                        id: 'new-agent',
                        alias: 'new-default',
                        type: 'claude',
                        enabled: true,
                        dockerImage: 'new:image',
                        configPath: '/tmp/claude',
                        supportedModels: [],
                        cliVersionType: 'broken',
                        cliVersion: 'latest',
                    },
                ],
            },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 400);
        assert.deepStrictEqual(res.body, {
            error: "Agent 'new-agent' has invalid cliVersionType 'broken'. Must be one of: default, tag, specific, custom",
        });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
        assert.strictEqual(resolveVersionMock.mock.calls.length, 0);
    });

    test('getSettings preserves legacy string-backed integer settings', async () => {
        const autoFollowupMock = mock.fn(async () => '7' as never);
        const autoResolveMock = mock.fn(async () => false);
        const prReviewModelMock = mock.fn(async () => '');
        const ultrafixGoalMock = mock.fn(async () => '8' as never);
        const ultrafixCyclesMock = mock.fn(async () => '9' as never);
        const ultrafixPauseMock = mock.fn(async () => '12' as never);
        const settingsMock = mock.fn(async () => ({}));
        const routes = createConfigRoutes({
            redisClient: {} as never,
            configStore: {
                loadSettings: settingsMock,
                loadModelReasoningLevel: async () => '',
                loadAutoFollowupScoreThreshold: autoFollowupMock,
                loadAutoResolveMergeConflicts: autoResolveMock,
                getConfig: async <T,>(_key: string, fallback: T) => fallback,
                loadPrReviewModel: prReviewModelMock,
                loadUltrafixRatingGoal: ultrafixGoalMock,
                loadUltrafixMaxCycles: ultrafixCyclesMock,
                loadUltrafixPauseSeconds: ultrafixPauseMock,
                loadDefaultMaxCostUsd: async () => 0,
                loadPlanUnattendedMaxIssues: async () => 25,
                loadDefaultMaxPlanCostUsd: async () => 0,
                loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
            },
        });
        const res = {
            body: undefined as Record<string, unknown> | undefined,
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
            status(_code: number) {
                return this;
            },
        };

        await routes.getSettings({} as never, res as never);

        assert.deepStrictEqual(res.body, {
            default_agent_alias: undefined,
            worker_concurrency: 5,
            github_user_whitelist: [],
            analysis_model_fast: '',
            planner_context_model: '',
            planner_generation_model: '',
            max_provider_replacements: 2,
            pr_review_prompt: '',
            pr_review_context_enabled: true,
            pr_review_context_model: '',
            pr_review_max_context_tokens: 0,
            pr_review_context_budget_percent: 100,
            epic_review_sub_pr_coverage: 'on',
            pr_review_repository_access: 'off',
            auto_followup_score_threshold: 7,
            deprecated_settings: {
                auto_followup_score_threshold: 'Deprecated: retained for REST compatibility only; post-implementation analysis was removed and this setting has no effect.',
            },
            clean_branch_update_mode: 'off',
            auto_resolve_merge_conflicts: false,
            auto_resolve_merge_conflicts_max_attempts: 3,
            usage_tips_enabled: true,
            dashboard_summary_enabled: false,
            ultrafix_independent: false,
            followup_requires_assignment: false,
            review_status_check_enabled: true,
            plan_dependency_links_readback: true,
            epic_tracking_issue_enabled: false,
            model_reasoning_level: '',
            pr_review_model: '',
            pr_review_use_panel: false,
            ultrafix_rating_goal: 8,
            ultrafix_max_cycles: 9,
            ultrafix_pause_seconds: 12,
            ultrafix_stall_limit: 4,
            ultrafix_validation: 'on_stall',
            ultrafix_review_panel_size: 1,
            ultrafix_review_models: [],
            ultrafix_review_exclude_author: true,
            default_max_cost_usd: 0,
            plan_unattended_max_issues: 25,
            default_max_plan_cost_usd: 0,
            agent_run_usage_pause_percent: 90,
            automation_unproductive_run_threshold: 3,
            ultrafix_ci_wait_timeout_ms: 7200000,
            goal_question_max_wait_ms: 86400000,
            ultrafix_escalation_enabled: false,
            ultrafix_escalation_models: [],
            ultrafix_escalation_patience: 3,
            ultrafix_escalation_max_reasoning_levels: 2,
            ...DEFAULT_WATCHDOG_SETTINGS_RESPONSE,
        });
        assert.strictEqual(settingsMock.mock.calls.length, 1);
        assert.strictEqual(autoFollowupMock.mock.calls.length, 1);
        assert.strictEqual(autoResolveMock.mock.calls.length, 1);
        assert.strictEqual(prReviewModelMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixGoalMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixCyclesMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixPauseMock.mock.calls.length, 1);
    });

    test('getSettings returns a persisted default agent alias', async () => {
        const autoFollowupMock = mock.fn(async () => 4);
        const autoResolveMock = mock.fn(async () => true);
        const prReviewModelMock = mock.fn(async () => 'review-model');
        const ultrafixGoalMock = mock.fn(async () => 8);
        const ultrafixCyclesMock = mock.fn(async () => 9);
        const ultrafixPauseMock = mock.fn(async () => 12);
        const settingsMock = mock.fn(async () => ({
            default_agent_alias: 'claude',
            worker_concurrency: 6,
            github_user_whitelist: ['alice'],
            analysis_model_fast: 'fast-model',
            planner_context_model: 'context-model',
            planner_generation_model: 'generation-model',
            pr_review_context_enabled: false,
            pr_review_context_model: 'codex:gpt-5.4-mini',
            pr_review_max_context_tokens: 120000,
            pr_review_context_budget_percent: 40,
        }));
        const routes = createConfigRoutes({
            redisClient: {} as never,
            configStore: {
                loadSettings: settingsMock,
                loadModelReasoningLevel: async () => '',
                loadAutoFollowupScoreThreshold: autoFollowupMock,
                loadAutoResolveMergeConflicts: autoResolveMock,
                getConfig: async <T,>(_key: string, fallback: T) => fallback,
                loadPrReviewModel: prReviewModelMock,
                loadUltrafixRatingGoal: ultrafixGoalMock,
                loadUltrafixMaxCycles: ultrafixCyclesMock,
                loadUltrafixPauseSeconds: ultrafixPauseMock,
                loadDefaultMaxCostUsd: async () => 0,
                loadPlanUnattendedMaxIssues: async () => 25,
                loadDefaultMaxPlanCostUsd: async () => 0,
                loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
            },
        });
        const res = {
            body: undefined as Record<string, unknown> | undefined,
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
            status(_code: number) {
                return this;
            },
        };

        await routes.getSettings({} as never, res as never);

        assert.deepStrictEqual(res.body, {
            default_agent_alias: 'claude',
            worker_concurrency: 6,
            github_user_whitelist: ['alice'],
            analysis_model_fast: 'fast-model',
            planner_context_model: 'context-model',
            planner_generation_model: 'generation-model',
            max_provider_replacements: 2,
            pr_review_prompt: '',
            pr_review_context_enabled: false,
            pr_review_context_model: 'codex:gpt-5.4-mini',
            pr_review_max_context_tokens: 120000,
            pr_review_context_budget_percent: 40,
            epic_review_sub_pr_coverage: 'on',
            pr_review_repository_access: 'off',
            auto_followup_score_threshold: 4,
            deprecated_settings: {
                auto_followup_score_threshold: 'Deprecated: retained for REST compatibility only; post-implementation analysis was removed and this setting has no effect.',
            },
            clean_branch_update_mode: 'off',
            auto_resolve_merge_conflicts: true,
            auto_resolve_merge_conflicts_max_attempts: 3,
            usage_tips_enabled: true,
            dashboard_summary_enabled: false,
            ultrafix_independent: false,
            followup_requires_assignment: false,
            review_status_check_enabled: true,
            plan_dependency_links_readback: true,
            epic_tracking_issue_enabled: false,
            model_reasoning_level: '',
            pr_review_model: 'review-model',
            pr_review_use_panel: false,
            ultrafix_rating_goal: 8,
            ultrafix_max_cycles: 9,
            ultrafix_pause_seconds: 12,
            ultrafix_stall_limit: 4,
            ultrafix_validation: 'on_stall',
            ultrafix_review_panel_size: 1,
            ultrafix_review_models: [],
            ultrafix_review_exclude_author: true,
            default_max_cost_usd: 0,
            plan_unattended_max_issues: 25,
            default_max_plan_cost_usd: 0,
            agent_run_usage_pause_percent: 90,
            automation_unproductive_run_threshold: 3,
            ultrafix_ci_wait_timeout_ms: 7200000,
            goal_question_max_wait_ms: 86400000,
            ultrafix_escalation_enabled: false,
            ultrafix_escalation_models: [],
            ultrafix_escalation_patience: 3,
            ultrafix_escalation_max_reasoning_levels: 2,
            ...DEFAULT_WATCHDOG_SETTINGS_RESPONSE,
        });
        assert.strictEqual(settingsMock.mock.calls.length, 1);
        assert.strictEqual(autoFollowupMock.mock.calls.length, 1);
        assert.strictEqual(autoResolveMock.mock.calls.length, 1);
        assert.strictEqual(prReviewModelMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixGoalMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixCyclesMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixPauseMock.mock.calls.length, 1);
    });

    test('getSettings falls back to defaults when persisted integer-backed settings are invalid', async () => {
        const autoFollowupMock = mock.fn(async () => 'invalid' as never);
        const autoResolveMock = mock.fn(async () => false);
        const prReviewModelMock = mock.fn(async () => '');
        const ultrafixGoalMock = mock.fn(async () => 8);
        const ultrafixCyclesMock = mock.fn(async () => 9);
        const ultrafixPauseMock = mock.fn(async () => 12);
        const settingsMock = mock.fn(async () => ({}));
        const routes = createConfigRoutes({
            redisClient: {} as never,
            configStore: {
                loadSettings: settingsMock,
                loadModelReasoningLevel: async () => '',
                loadAutoFollowupScoreThreshold: autoFollowupMock,
                loadAutoResolveMergeConflicts: autoResolveMock,
                // Explicit opt-ins survive an unrelated invalid integer setting.
                getConfig: async <T,>(key: string, fallback: T) => (key === 'dashboard_summary_enabled' || key === 'ultrafix_independent' ? true as T : fallback),
                loadPrReviewModel: prReviewModelMock,
                loadUltrafixRatingGoal: ultrafixGoalMock,
                loadUltrafixMaxCycles: ultrafixCyclesMock,
                loadUltrafixPauseSeconds: ultrafixPauseMock,
                loadDefaultMaxCostUsd: async () => 0,
                loadPlanUnattendedMaxIssues: async () => 25,
                loadDefaultMaxPlanCostUsd: async () => 0,
                loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
            },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
            status(code: number) {
                this.statusCode = code;
                return this;
            },
        };

        await routes.getSettings({} as never, res as never);

        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(res.body, {
            default_agent_alias: undefined,
            worker_concurrency: 5,
            github_user_whitelist: [],
            analysis_model_fast: '',
            planner_context_model: '',
            planner_generation_model: '',
            max_provider_replacements: 2,
            pr_review_prompt: '',
            pr_review_context_enabled: true,
            pr_review_context_model: '',
            pr_review_max_context_tokens: 0,
            pr_review_context_budget_percent: 100,
            epic_review_sub_pr_coverage: 'on',
            pr_review_repository_access: 'off',
            auto_followup_score_threshold: 4,
            deprecated_settings: {
                auto_followup_score_threshold: 'Deprecated: retained for REST compatibility only; post-implementation analysis was removed and this setting has no effect.',
            },
            clean_branch_update_mode: 'off',
            auto_resolve_merge_conflicts: false,
            auto_resolve_merge_conflicts_max_attempts: 3,
            usage_tips_enabled: true,
            dashboard_summary_enabled: true,
            ultrafix_independent: true,
            followup_requires_assignment: false,
            review_status_check_enabled: true,
            plan_dependency_links_readback: true,
            epic_tracking_issue_enabled: false,
            model_reasoning_level: '',
            pr_review_model: '',
            pr_review_use_panel: false,
            ultrafix_rating_goal: 8,
            ultrafix_max_cycles: 9,
            ultrafix_pause_seconds: 12,
            ultrafix_stall_limit: 4,
            ultrafix_validation: 'on_stall',
            ultrafix_review_panel_size: 1,
            ultrafix_review_models: [],
            ultrafix_review_exclude_author: true,
            default_max_cost_usd: 0,
            plan_unattended_max_issues: 25,
            default_max_plan_cost_usd: 0,
            agent_run_usage_pause_percent: 90,
            automation_unproductive_run_threshold: 3,
            ultrafix_ci_wait_timeout_ms: 7200000,
            goal_question_max_wait_ms: 86400000,
            ultrafix_escalation_enabled: false,
            ultrafix_escalation_models: [],
            ultrafix_escalation_patience: 3,
            ultrafix_escalation_max_reasoning_levels: 2,
            ...DEFAULT_WATCHDOG_SETTINGS_RESPONSE,
            invalid_settings: {
                auto_followup_score_threshold: 'invalid',
            },
        });
        assert.strictEqual(settingsMock.mock.calls.length, 1);
        assert.strictEqual(autoFollowupMock.mock.calls.length, 1);
        assert.strictEqual(autoResolveMock.mock.calls.length, 1);
        assert.strictEqual(prReviewModelMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixGoalMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixCyclesMock.mock.calls.length, 1);
        assert.strictEqual(ultrafixPauseMock.mock.calls.length, 1);
    });

    test('applyAgentsUpdate replaces a submitted dockerImage with the managed bundle image', async () => {
        const registry = {
            refresh: mock.fn(async () => {}),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'private.registry/propr/custom:1.2.3',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore: {
                loadAgents: async () => currentAgents as never[],
                loadSettings: async () => currentSettings,
                handleSettingsSaveSideEffects: () => {},
            },
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 200);
        assert.match(String((result.body.agents as Array<Record<string, unknown>>)[0]?.dockerImage), /^propr\/agent:bundle-[0-9a-f]{12}-[0-9a-f]{6}$/);
    });

    test('normalizeAgentsConfig trims supportedModels entries', () => {
        const normalized = normalizeAgentsConfig([
            {
                id: 'agent-1',
                alias: ' agent-1 ',
                type: 'claude',
                enabled: true,
                dockerImage: 'claude:image',
                configPath: '/tmp/claude',
                supportedModels: [' claude-sonnet-4-6 ', 'claude-opus-4-6'],
                cliVersionType: 'default',
                cliVersion: 'latest',
            },
        ] as never);

        assert.deepStrictEqual(normalized[0]?.supportedModels, ['claude-sonnet-4-6', 'claude-opus-4-6']);
        assert.strictEqual(normalized[0]?.alias, 'agent-1');
        assert.strictEqual(normalized[0]?.cliVersion, undefined);
    });

    test('applyAgentsUpdate accepts agents without dockerImage and derives it server-side', async () => {
        const contentHashMock = mock.fn(() => 'abc123');
        const registry = {
            refresh: mock.fn(async () => {}),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
            configStore: {
                loadAgents: async () => currentAgents as never[],
                loadSettings: async () => currentSettings,
                handleSettingsSaveSideEffects: () => {},
            },
            database: createTestDatabase(),
            preparationDeps: { computeContentHash: contentHashMock },
            registry,
        });

        assert.strictEqual(result.status, 200);
        assert.strictEqual(typeof (result.body.agents as Array<Record<string, unknown>>)[0]?.dockerImage, 'string');
        assert.match(String((result.body.agents as Array<Record<string, unknown>>)[0]?.dockerImage), /^propr\/agent:bundle-[0-9a-f]{12}-abc123$/);
        contentHashMock.mock.restore();
    });

    test('findLatestHistoryEntryWithSessionId returns the latest live execution session entry', () => {
        const entry = findLatestHistoryEntryWithSessionId([
            { state: 'claude_execution', metadata: { sessionId: 'older-session' } },
            { state: 'processing', metadata: {} },
            { state: 'codex_execution', metadata: { sessionId: 'codex-session' } },
        ]);

        assert.deepStrictEqual(entry, {
            state: 'codex_execution',
            metadata: { sessionId: 'codex-session' },
        });
    });

    test('findLatestHistoryEntryWithSessionId ignores non-execution states with session metadata', () => {
        const entry = findLatestHistoryEntryWithSessionId([
            { state: 'claude_execution', metadata: { sessionId: 'live-session' } },
            { state: 'post_processing', metadata: { sessionId: 'stale-session' } },
            { state: 'completed', metadata: { sessionId: 'completed-session' } },
        ]);

        assert.deepStrictEqual(entry, {
            state: 'claude_execution',
            metadata: { sessionId: 'live-session' },
        });
    });

    test('withConfigLock renews the lock while a long operation is running', async () => {
        const redisState = new Map<string, string>();
        const redisClient = {
            set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                if (opts.NX && redisState.has(key)) return null;
                redisState.set(key, value);
                return 'OK';
            }),
            del: mock.fn(async (key: string) => {
                redisState.delete(key);
                return 1;
            }),
            eval: mock.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
                const [key] = options.keys;
                const [lockValue, timeoutSeconds] = options.arguments;
                if (timeoutSeconds === undefined) {
                    if (redisState.get(key) === lockValue) {
                        redisState.delete(key);
                        return 1;
                    }
                    return 0;
                }
                if (redisState.get(key) !== lockValue) {
                    return 0;
                }
                return 1;
            }),
        };

        const result = await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async () => {
                await new Promise(resolve => setTimeout(resolve, 35));
                return { status: 200, body: { success: true } };
            },
            { timeoutSeconds: 1, renewalIntervalMs: 10 },
        );

        assert.strictEqual(result.status, 200);
        assert.ok(redisClient.eval.mock.calls.length >= 2);
        assert.strictEqual(redisState.has('config:test:lock'), false);
    });

    test('withConfigLock preserves a successful result when lock release fails', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
            eval: mock.fn(async (_script: string, options: { arguments: string[] }) => {
                if (options.arguments.length === 1) {
                    throw new Error('unlock failed');
                }
                return 1;
            }),
        };

        const result = await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async () => ({ status: 200, body: { success: true } }),
        );

        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(result.body, { success: true });
    });

    test('withConfigLock does not delete a lock that has been replaced by another owner in the transaction fallback', async () => {
        const redisState = new Map<string, string>();
        let watchedKey: string | null = null;
        const redisClient = {
            set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                if (opts.NX && redisState.has(key)) return null;
                redisState.set(key, value);
                return 'OK';
            }),
            get: mock.fn(async (key: string) => redisState.get(key) ?? null),
            watch: mock.fn(async (key: string) => {
                watchedKey = key;
            }),
            unwatch: mock.fn(async () => {
                watchedKey = null;
            }),
            multi: mock.fn(() => ({
                del(key: string) {
                    return {
                        exec: async () => {
                            if (watchedKey !== key || redisState.get(key) !== 'someone-else') {
                                return null;
                            }
                            redisState.delete(key);
                            return [1];
                        },
                    };
                },
            })),
        };

        await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async () => {
                redisState.set('config:test:lock', 'someone-else');
                return { status: 200, body: { success: true } };
            },
            { renewalIntervalMs: 0 },
        );

        assert.strictEqual(redisState.get('config:test:lock'), 'someone-else');
    });

    test('postRepos logs activity after releasing the repo config lock', async () => {
        const redisState = new Map<string, string>();
        let lockHeldDuringActivityLog: boolean | null = null;
        const saveReposMock = mock.fn(async () => true);
        const routes = createConfigRoutes({
            redisClient: {
                set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                    if (opts.NX && redisState.has(key)) return null;
                    redisState.set(key, value);
                    return 'OK';
                }),
                publish: mock.fn(async () => 1),
                eval: mock.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
                    const [key] = options.keys;
                    const [lockValue, timeoutSeconds] = options.arguments;
                    if (timeoutSeconds === undefined) {
                        if (redisState.get(key) === lockValue) {
                            redisState.delete(key);
                            return 1;
                        }
                        return 0;
                    }
                    return redisState.get(key) === lockValue ? 1 : 0;
                }),
                lPush: mock.fn(async () => {
                    lockHeldDuringActivityLog = redisState.has('config:repos:lock');
                    return 1;
                }),
                lTrim: mock.fn(async () => 'OK'),
            } as never,
            configStore: {
                loadMonitoredReposRaw: async () => [],
                saveMonitoredRepos: saveReposMock,
                clearRemovedRepositoryIndexData: async () => {},
            },
            database: {
                transaction: async (callback: (trx: never) => Promise<unknown>) => callback({} as never),
            } as never,
        });
        const res = {
            setHeader() {},
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postRepos({
            body: {
                repos_to_monitor: [
                    { name: 'integry/propr', enabled: true },
                ],
            },
            user: { username: 'alice' },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(lockHeldDuringActivityLog, false);
        assert.strictEqual(saveReposMock.mock.calls.length, 1);
    });

    test('postSettings short-circuits empty updates before acquiring the shared settings lock', async () => {
        const redisClient = {
            set: mock.fn(async () => 'OK'),
        };
        const routes = createConfigRoutes({ redisClient: redisClient as never });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postSettings({ body: { settings: {} } } as never, res as never);

        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(res.body, { success: true, settings: {}, noop: true });
        assert.strictEqual(redisClient.set.mock.calls.length, 0);
    });

    test('withConfigLock reports lock loss when ownership changes during renewal', async () => {
        const redisState = new Map<string, string>();
        const redisClient = {
            set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                if (opts.NX && redisState.has(key)) return null;
                redisState.set(key, value);
                return 'OK';
            }),
            del: mock.fn(async (key: string) => {
                redisState.delete(key);
                return 1;
            }),
            eval: mock.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
                const [key] = options.keys;
                const [lockValue, timeoutSeconds] = options.arguments;
                if (timeoutSeconds === undefined) {
                    if (redisState.get(key) === lockValue) {
                        redisState.delete(key);
                        return 1;
                    }
                    return 0;
                }
                return redisState.get(key) === lockValue ? 1 : 0;
            }),
        };

        const result = await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async () => {
                await new Promise(resolve => setTimeout(resolve, 5));
                redisState.set('config:test:lock', 'someone-else');
                await new Promise(resolve => setTimeout(resolve, 20));
                return { status: 200, body: { success: true } };
            },
            { timeoutSeconds: 1, renewalIntervalMs: 10 },
        );

        assert.strictEqual(result.status, 409);
        assert.deepStrictEqual(result.body, {
            error: 'Configuration update lock was lost before the operation completed. Verify the current configuration before retrying.',
            lock_lost: true,
        });
        assert.strictEqual(redisState.get('config:test:lock'), 'someone-else');
    });

    test('withConfigLock fails closed when lock loss is detected after the protected operation returns', async () => {
        const redisState = new Map<string, string>();
        const redisClient = {
            set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                if (opts.NX && redisState.has(key)) return null;
                redisState.set(key, value);
                return 'OK';
            }),
            del: mock.fn(async (key: string) => {
                redisState.delete(key);
                return 1;
            }),
            eval: mock.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
                const [key] = options.keys;
                const [lockValue, timeoutSeconds] = options.arguments;
                if (timeoutSeconds === undefined) {
                    if (redisState.get(key) === lockValue) {
                        redisState.delete(key);
                        return 1;
                    }
                    return 0;
                }
                return redisState.get(key) === lockValue ? 1 : 0;
            }),
        };

        const result = await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async lock => {
                lock.markCommitted();
                await new Promise(resolve => setTimeout(resolve, 5));
                redisState.set('config:test:lock', 'someone-else');
                await new Promise(resolve => setTimeout(resolve, 20));
                return { status: 200, body: { success: true } };
            },
            { timeoutSeconds: 1, renewalIntervalMs: 10 },
        );

        assert.strictEqual(result.status, 409);
        assert.deepStrictEqual(result.body, {
            success: true,
            warning: 'Configuration changes were committed, but the update lock was lost afterward. Verify the current configuration before retrying.',
            committed: true,
            lock_lost_after_commit: true,
        });
    });

    test('withConfigLock reports committed state when the final ownership check first detects replacement', async () => {
        let currentLockValue: string | null = null;
        let renewalCalls = 0;
        const redisClient = {
            set: mock.fn(async (_key: string, value: string) => {
                currentLockValue = value;
                return 'OK';
            }),
            eval: mock.fn(async (_script: string, options: { arguments: string[] }) => {
                const [lockValue, timeoutSeconds] = options.arguments;
                if (timeoutSeconds === undefined) {
                    if (currentLockValue === lockValue) currentLockValue = null;
                    return 1;
                }
                renewalCalls += 1;
                if (renewalCalls === 1) currentLockValue = 'replacement-owner';
                return 0;
            }),
        };

        const result = await withConfigLock(
            redisClient as never,
            'config:test:lock',
            async lock => {
                lock.markCommitted();
                return { status: 200, body: { success: true } };
            },
            { renewalIntervalMs: 0 },
        );

        assert.strictEqual(renewalCalls, 1);
        assert.strictEqual(result.status, 409);
        assert.deepStrictEqual(result.body, {
            success: true,
            warning: 'Configuration changes were committed, but the update lock was lost afterward. Verify the current configuration before retrying.',
            committed: true,
            lock_lost_after_commit: true,
        });
        assert.strictEqual(currentLockValue, 'replacement-owner');
    });

    test('parseClaudeOutputToConversationResult preserves usage on assistant lines with content', () => {
        const result = parseClaudeOutputToConversationResult(JSON.stringify({
            type: 'assistant',
            timestamp: '2026-05-05T07:00:00.000Z',
            message: {
                content: [
                    { type: 'text', text: 'Thinking' },
                ],
                usage: {
                    input_tokens: 11,
                    output_tokens: 7,
                    cache_creation_input_tokens: 3,
                    cache_read_input_tokens: 2,
                },
            },
        }));

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'Thinking', timestamp: '2026-05-05T07:00:00.000Z' },
        ]);
        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 11,
            output_tokens: 7,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 2,
        });
    });

    test('applyAgentsUpdate does not fail after commit when activity logging throws', async () => {
        const registry = {
            refresh: mock.fn(async () => {}),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
            saveAgents: async (agents: never[]) => {
                currentAgents = agents as Array<Record<string, unknown>>;
                return true;
            },
            saveSettings: async (settings: Record<string, unknown>) => {
                currentSettings = { ...currentSettings, ...settings };
                return true;
            },
        };

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            username: 'alice',
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {
                throw new Error('redis unavailable');
            },
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 200);
        assert.strictEqual(result.body.success, true);
        assert.match(String(result.body.agents?.[0]?.dockerImage), /^propr\/agent:bundle-/);
        assert.strictEqual(currentSettings.default_agent_alias, 'new-default');
    });

    test('applyAgentsUpdate reports committed state when publishing agent updates fails after commit', async () => {
        const registry = {
            refresh: mock.fn(async () => {}),
            setDefaultAgentAlias: mock.fn((_alias: string | null) => {}),
        };
        const configStore = {
            loadAgents: async () => currentAgents as never[],
            loadSettings: async () => currentSettings,
            handleSettingsSaveSideEffects: () => {},
        };

        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: [],
                },
            ],
            publishConfigUpdate: async () => {
                throw new Error('publish failed');
            },
            logActivityHelper: async () => {},
            configStore,
            database: createTestDatabase(),
            registry,
        });

        assert.strictEqual(result.status, 500);
        assert.deepStrictEqual(result.body, {
            error: 'Agent configuration was saved, but publishing the config update notification failed. Other processes may still be using stale configuration.',
            committed: true,
        });
        assert.strictEqual(registry.refresh.mock.calls.length, 1);
        assert.strictEqual(registry.setDefaultAgentAlias.mock.calls[0].arguments[0], 'new-default');
    });

    test('parseStoredOutputContent parses Claude JSONL output', () => {
        const parsed = parseStoredOutputContent('{"type":"assistant","message":{"content":[{"type":"text","text":"Claude says hi"}]}}\n');

        assert.strictEqual(parsed.format, 'claude');
        assert.ok(parsed.parsed);
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'thought', content: 'Claude says hi', timestamp: parsed.parsed?.events[0].timestamp },
        ]);
    });

    test('parseStoredOutputContent parses Codex assistant output', () => {
        const parsed = parseStoredOutputContent('{"type":"message","role":"assistant","content":"Codex says hi"}\n');

        assert.strictEqual(parsed.format, 'codex');
        assert.ok(parsed.parsed);
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'thought', content: 'Codex says hi', timestamp: undefined },
        ]);
    });

    test('parseOpenCodeOutputToConversationResult preserves multiple assistant messages', () => {
        const result = parseOpenCodeOutputToConversationResult([
            '{"type":"message","sessionID":"session-a","timestamp":"2026-05-05T00:00:00.000Z","message":{"role":"assistant","content":"First answer"}}',
            '{"type":"message","sessionID":"session-a","timestamp":"2026-05-05T00:00:02.000Z","message":{"role":"assistant","parts":[{"type":"text","text":"Second "},{"type":"text","text":"answer"}]}}',
        ].join('\n'));

        assert.deepStrictEqual(result?.events, [
            { type: 'message', content: 'First answer', timestamp: '2026-05-05T00:00:00.000Z' },
            { type: 'message', content: 'Second answer', timestamp: '2026-05-05T00:00:02.000Z' },
        ]);
    });

    test('parseOpenCodeOutputToConversationResult buffers stored delta output', () => {
        const result = parseOpenCodeOutputToConversationResult([
            '{"type":"delta","sessionID":"session-a","timestamp":"2026-05-05T00:00:00.000Z","delta":"Hello "}',
            '{"type":"delta","sessionID":"session-a","timestamp":"2026-05-05T00:00:01.000Z","delta":"world"}',
            '{"type":"message","sessionID":"session-a","timestamp":"2026-05-05T00:00:02.000Z","message":{"role":"assistant","content":"Done"}}',
        ].join('\n'));

        assert.deepStrictEqual(result?.events, [
            { type: 'thought', content: 'Hello world', timestamp: '2026-05-05T00:00:00.000Z' },
            { type: 'message', content: 'Done', timestamp: '2026-05-05T00:00:02.000Z' },
        ]);
    });

    test('parseOpenCodeOutputToConversationResult avoids duplicate aggregate and part text', () => {
        const result = parseOpenCodeOutputToConversationResult(
            '{"type":"message","sessionID":"session-a","message":{"role":"assistant","content":"Duplicated","parts":[{"type":"text","text":"Duplicated"}]}}\n'
        );

        assert.deepStrictEqual(result?.events, [
            { type: 'message', content: 'Duplicated', timestamp: result?.events[0].timestamp },
        ]);
    });

    test('parseOpenCodeOutputToConversationResult avoids duplicate top-level and message text', () => {
        const result = parseOpenCodeOutputToConversationResult(
            '{"type":"message","sessionID":"session-a","part":{"type":"text","text":"Duplicated"},"message":{"role":"assistant","content":"Duplicated"}}\n'
        );

        assert.deepStrictEqual(result?.events, [
            { type: 'message', content: 'Duplicated', timestamp: result?.events[0].timestamp },
        ]);
    });

    test('parseOpenCodeOutputToConversationResult does not treat user parts as assistant text', () => {
        const result = parseOpenCodeOutputToConversationResult(
            '{"type":"message","sessionID":"session-a","part":{"type":"text","text":"hidden"},"message":{"role":"user","content":"user text"}}\n'
        );

        assert.strictEqual(result, null);
    });

    test('parseOpenCodeOutputToConversationResult preserves tool events', () => {
        const result = parseOpenCodeOutputToConversationResult([
            '{"type":"tool_use","sessionID":"session-a","tool_name":"Shell","tool_id":"tool-1","parameters":{"command":"npm test"},"timestamp":"2026-05-05T00:00:00.000Z"}',
            '{"type":"tool_result","sessionID":"session-a","tool_id":"tool-1","output":"passed","status":"success","timestamp":"2026-05-05T00:00:01.000Z"}',
        ].join('\n'));

        assert.deepStrictEqual(result?.events, [
            { type: 'tool_use', toolName: 'Shell', input: { command: 'npm test' }, id: 'tool-1', timestamp: '2026-05-05T00:00:00.000Z' },
            { type: 'tool_result', toolUseId: 'tool-1', result: 'passed', isError: false, timestamp: '2026-05-05T00:00:01.000Z' },
        ]);
    });

    test('parseOpenCodeOutputToConversationResult reads response text containers', () => {
        const result = parseOpenCodeOutputToConversationResult(
            '{"type":"message","sessionID":"session-a","response":{"text":"Response text"},"timestamp":"2026-05-05T00:00:00.000Z"}\n'
        );

        assert.deepStrictEqual(result?.events, [
            { type: 'thought', content: 'Response text', timestamp: '2026-05-05T00:00:00.000Z' },
        ]);
    });

    test('parseStoredOutputContent parses strongly identified OpenCode output', () => {
        const parsed = parseStoredOutputContent('{"type":"message","sessionID":"session-a","message":{"role":"assistant","content":"OpenCode says hi"}}\n');

        assert.strictEqual(parsed.format, 'opencode');
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'message', content: 'OpenCode says hi', timestamp: parsed.parsed?.events[0].timestamp },
        ]);
    });

    test('parseStoredOutputContent detects OpenCode after initial metadata lines', () => {
        const parsed = parseStoredOutputContent([
            '{"event":"metadata","source":"worker"}',
            '{"type":"text","text":"OpenCode says hi","timestamp":"2026-05-05T00:00:00.000Z"}',
        ].join('\n'));

        assert.strictEqual(parsed.format, 'opencode');
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'thought', content: 'OpenCode says hi', timestamp: '2026-05-05T00:00:00.000Z' },
        ]);
    });

    test('parseStoredOutputContent lets strong OpenCode lines override generic envelopes', () => {
        const parsed = parseStoredOutputContent([
            '{"type":"message","message":{"content":"generic"}}',
            '{"type":"result","sessionID":"session-a","usage":{"input_tokens":18,"output_tokens":5,"cache_read_input_tokens":4}}',
        ].join('\n'));

        assert.strictEqual(parsed.format, 'opencode');
        assert.deepStrictEqual(parsed.parsed?.tokenUsage, {
            input_tokens: 18,
            output_tokens: 5,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 4,
        });
    });

    test('parseStoredOutputContent detects OpenCode tool events before Codex fallback', () => {
        const parsed = parseStoredOutputContent(
            '{"type":"tool_use","sessionID":"session-a","tool_name":"Shell","tool_id":"tool-1","parameters":{"command":"npm test"},"timestamp":"2026-05-05T00:00:00.000Z"}\n'
        );

        assert.strictEqual(parsed.format, 'opencode');
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'tool_use', toolName: 'Shell', input: { command: 'npm test' }, id: 'tool-1', timestamp: '2026-05-05T00:00:00.000Z' },
        ]);
    });

    test('parseStoredOutputContent keeps ambiguous result-only usage output on the Codex path', () => {
        const parsed = parseStoredOutputContent('{"type":"result","usage":{"input_tokens":10,"output_tokens":3}}\n');

        assert.strictEqual(parsed.format, 'codex');
        assert.deepStrictEqual(parsed.parsed?.tokenUsage, {
            input_tokens: 10,
            output_tokens: 3,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
        });
    });

    test('parseStoredOutputContent parses top-level OpenCode text stream output', () => {
        const parsed = parseStoredOutputContent([
            '{"type":"text","text":"OpenCode top-level","timestamp":"2026-05-05T00:00:00.000Z"}',
            '{"type":"error","sessionID":"session-a","error":{"message":"boom"},"timestamp":"2026-05-05T00:00:01.000Z"}',
        ].join('\n'));

        assert.strictEqual(parsed.format, 'opencode');
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'thought', content: 'OpenCode top-level', timestamp: '2026-05-05T00:00:00.000Z' },
            { type: 'tool_result', result: 'boom', isError: true, timestamp: '2026-05-05T00:00:01.000Z' },
        ]);
    });

    test('parseStoredOutputContent parses pretty Vibe transcript arrays', () => {
        const parsed = parseStoredOutputContent(JSON.stringify([
            { role: 'system', content: 'System prompt should not appear' },
            {
                role: 'assistant',
                content: '',
                reasoning_content: 'I will inspect the file.',
                tool_calls: [{
                    id: 'tool-1',
                    function: {
                        name: 'read_file',
                        arguments: '{"path":"vibe_test.py"}',
                    },
                }],
            },
            {
                role: 'tool',
                tool_call_id: 'tool-1',
                name: 'read_file',
                content: 'content: print("Hello from Vibe")',
            },
            {
                role: 'assistant',
                content: 'Changed the greeting to Yo from Vibe.',
            },
        ], null, 2));

        assert.strictEqual(parsed.format, 'vibe');
        assert.ok(parsed.parsed);
        assert.deepStrictEqual(parsed.parsed?.events.map(event => event.type), ['thought', 'tool_use', 'tool_result', 'thought']);
        assert.strictEqual(parsed.parsed?.events[0].content, 'I will inspect the file.');
        assert.strictEqual(parsed.parsed?.events[1].toolName, 'read_file');
        assert.deepStrictEqual(parsed.parsed?.events[1].input, { path: 'vibe_test.py' });
        assert.strictEqual(parsed.parsed?.events[2].result, 'content: print("Hello from Vibe")');
        assert.strictEqual(parsed.parsed?.events[3].content, 'Changed the greeting to Yo from Vibe.');
        assert.ok(!JSON.stringify(parsed.parsed).includes('System prompt should not appear'));
    });

    test('parseCodexOutputToConversationResult preserves token usage without conversation events', () => {
        const result = parseCodexOutputToConversationResult('{"type":"turn.completed","usage":{"input_tokens":12,"cached_input_tokens":3,"output_tokens":4}}\n');

        assert.deepStrictEqual(result, {
            events: [],
            todos: [],
            currentTask: null,
            tokenUsage: {
                input_tokens: 9,
                output_tokens: 4,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 3,
            },
        });
    });

    test('parseCodexOutputToConversationResult keeps command completion events even when no output is produced', () => {
        const result = parseCodexOutputToConversationResult([
            '{"type":"item.started","item":{"type":"command_execution","command":"npm test"},"timestamp":"2026-05-05T00:00:00.000Z"}',
            '{"type":"item.completed","item":{"type":"command_execution","command":"npm test","exit_code":0},"timestamp":"2026-05-05T00:00:05.000Z"}',
        ].join('\n'));

        assert.deepStrictEqual(result?.events, [
            { type: 'tool_use', toolName: 'command_execution', input: { command: 'npm test' }, timestamp: '2026-05-05T00:00:00.000Z' },
            { type: 'tool_result', result: '', isError: false, timestamp: '2026-05-05T00:00:05.000Z' },
        ]);
    });

    test('parseStoredOutputContent treats Codex error-first output as Codex, not Claude', () => {
        const parsed = parseStoredOutputContent('{"type":"error","message":"boom"}\n');

        assert.strictEqual(parsed.format, 'codex');
        assert.ok(parsed.parsed);
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'tool_result', result: 'boom', isError: true, timestamp: undefined },
        ]);
    });

    test('parseStoredOutputContent falls back to raw output for unsupported streams', () => {
        const parsed = parseStoredOutputContent('{"event":"gemini","message":"hello from gemini"}\n');

        assert.strictEqual(parsed.format, 'unknown');
        assert.strictEqual(parsed.parsed, null);
        assert.deepStrictEqual(parsed.rawFallback, {
            events: [{ type: 'thought', content: '{"event":"gemini","message":"hello from gemini"}' }],
            todos: [],
            currentTask: null,
            tokenUsage: null,
        });
    });

    test('detectStoredOutputFormat does not classify message-only JSON as Claude', () => {
        assert.strictEqual(detectStoredOutputFormat('{"message":"plain message"}\n'), 'unknown');
    });

    test('detectStoredOutputFormat does not treat generic message envelopes as OpenCode', () => {
        assert.strictEqual(detectStoredOutputFormat('{"type":"message","message":{"content":"generic"}}\n'), 'codex');
    });

    test('detectStoredOutputFormat does not treat generic sessionId envelopes as OpenCode', () => {
        assert.strictEqual(detectStoredOutputFormat('{"type":"message","sessionId":"generic-session","message":{"content":"generic"}}\n'), 'codex');
    });

    test('parseStoredOutputContent keeps Claude assistant JSONL with session_id on the Claude path', () => {
        const parsed = parseStoredOutputContent('{"type":"assistant","session_id":"claude-session","message":{"content":[{"type":"text","text":"Claude says hi"}]}}\n');

        assert.strictEqual(parsed.format, 'claude');
        assert.deepStrictEqual(parsed.parsed?.events, [
            { type: 'thought', content: 'Claude says hi', timestamp: parsed.parsed?.events[0].timestamp },
        ]);
    });

    test('detectStoredOutputFormat does not treat generic session_id envelopes as OpenCode', () => {
        assert.strictEqual(detectStoredOutputFormat('{"type":"message","session_id":"generic-session","message":{"content":"generic"}}\n'), 'codex');
    });

    test('parseOpenCodeOutputToConversationResult normalizes Unix-second timestamps', () => {
        const result = parseOpenCodeOutputToConversationResult('{"type":"text","text":"OpenCode seconds","timestamp":1714867200}\n');

        assert.deepStrictEqual(result?.events, [
            { type: 'thought', content: 'OpenCode seconds', timestamp: '2024-05-05T00:00:00.000Z' },
        ]);
    });

    test('parseRedisOutput preserves cache-only OpenCode token usage', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","usage":{"cache_creation_input_tokens":4,"cache_read_input_tokens":6}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 4,
            cache_read_input_tokens: 6,
        });
    });

    test('parseRedisOutput aggregates per-event OpenCode token usage', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","usage":{"input_tokens":3,"output_tokens":1}}',
            '{"type":"message","sessionID":"session-a","usage":{"input_tokens":2,"cache_read_input_tokens":4}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 5,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 4,
        });
    });

    test('parseRedisOutput reads nested OpenCode token usage', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","message":{"role":"assistant","content":"hi","usage":{"input_tokens":4,"output_tokens":2}}}',
            '{"type":"message","sessionID":"session-a","response":{"usage":{"cache_read_input_tokens":3}}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 4,
            output_tokens: 2,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 3,
        });
    });

    test('parseRedisOutput does not overcount cumulative OpenCode usage snapshots', () => {
        const result = parseRedisOutput([
            '{"type":"result","sessionID":"session-a","usage":{"input_tokens":10,"output_tokens":2}}',
            '{"type":"result","sessionID":"session-a","usage":{"input_tokens":18,"output_tokens":5,"cache_read_input_tokens":4}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 18,
            output_tokens: 5,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 4,
        });
    });

    test('parseRedisOutput preserves OpenCode numeric-string token usage', () => {
        const result = parseRedisOutput([
            '{"type":"result","sessionID":"session-a","usage":{"input_tokens":"18","output_tokens":"5","cache_creation_input_tokens":"2","cache_read_input_tokens":"4"}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 18,
            output_tokens: 5,
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 4,
        });
    });

    test('parseRedisOutput sums increasing per-event OpenCode usage outside result snapshots', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","usage":{"input_tokens":10,"output_tokens":2}}',
            '{"type":"message","sessionID":"session-a","usage":{"input_tokens":18,"output_tokens":5,"cache_read_input_tokens":4}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 28,
            output_tokens: 7,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 4,
        });
    });

    test('parseRedisOutput does not double count final top-level usage after nested usage', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","message":{"role":"assistant","content":"one","usage":{"input_tokens":10,"output_tokens":2}}}',
            '{"type":"message","sessionID":"session-a","message":{"role":"assistant","content":"two","usage":{"input_tokens":8,"output_tokens":3}}}',
            '{"type":"result","sessionID":"session-a","usage":{"input_tokens":18,"output_tokens":5}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 18,
            output_tokens: 5,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
        });
    });

    test('parseRedisOutput keeps ambiguous result-only usage without a session ID on the Codex path', () => {
        const result = parseRedisOutput([
            '{"type":"result","usage":{"input_tokens":10,"output_tokens":3}}',
        ]);

        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 10,
            output_tokens: 3,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
        });
    });

    test('parseRedisOutput normalizes Unix-second timestamps', () => {
        const result = parseRedisOutput([
            '{"type":"text","text":"OpenCode seconds","timestamp":1714867200}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'OpenCode seconds', timestamp: '2024-05-05T00:00:00.000Z' },
        ]);
    });

    test('parseRedisOutput leaves Gemini tool events with stats on the Gemini path', () => {
        const result = parseRedisOutput([
            '{"type":"tool_use","tool_name":"Shell","tool_id":"tool-1","parameters":{"command":"npm test"},"stats":{"input_tokens":10}}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'tool_use', toolName: 'Shell', input: { command: 'npm test' }, id: 'tool-1', timestamp: result.events[0].timestamp },
        ]);
        assert.strictEqual(result.tokenUsage, null);
    });

    test('parseRedisOutput leaves Gemini result stats on the Gemini path', () => {
        const result = parseRedisOutput([
            '{"type":"message","role":"assistant","delta":true,"content":"Gemini "}',
            '{"type":"message","role":"assistant","delta":true,"content":"done"}',
            '{"type":"result","stats":{"input_tokens":10,"output_tokens":3}}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'Gemini done', timestamp: result.events[0].timestamp },
        ]);
        assert.deepStrictEqual(result.tokenUsage, {
            input_tokens: 10,
            output_tokens: 3,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
        });
    });

    test('parseRedisOutput preserves OpenCode tool events with session IDs', () => {
        const result = parseRedisOutput([
            '{"type":"tool_use","sessionID":"session-a","tool_name":"Shell","tool_id":"tool-1","parameters":{"command":"npm test"}}',
            '{"type":"tool_result","sessionID":"session-a","tool_id":"tool-1","output":"passed","status":"success"}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'tool_use', toolName: 'Shell', input: { command: 'npm test' }, id: 'tool-1', timestamp: result.events[0].timestamp },
            { type: 'tool_result', toolUseId: 'tool-1', result: 'passed', isError: false, timestamp: result.events[1].timestamp },
        ]);
    });

    test('parseRedisOutput reads OpenCode response text containers', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","response":{"content":"Redis response"},"timestamp":"2026-05-05T00:00:00.000Z"}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'Redis response', timestamp: '2026-05-05T00:00:00.000Z' },
        ]);
    });

    test('parseRedisOutput keeps the first OpenCode delta timestamp when flushing', () => {
        const result = parseRedisOutput([
            '{"type":"delta","sessionID":"session-a","delta":"Hello ","timestamp":"2026-05-05T00:00:00.000Z"}',
            '{"type":"delta","sessionID":"session-a","delta":"world","timestamp":"2026-05-05T00:00:01.000Z"}',
            '{"type":"tool_use","sessionID":"session-a","tool_name":"Shell","parameters":{"command":"npm test"},"timestamp":"2026-05-05T00:00:02.000Z"}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'Hello world', timestamp: '2026-05-05T00:00:00.000Z' },
            { type: 'tool_use', toolName: 'Shell', input: { command: 'npm test' }, id: undefined, timestamp: '2026-05-05T00:00:02.000Z' },
        ]);
    });

    test('parseRedisOutput ignores sessionID-only OpenCode envelopes', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a"}',
        ]);

        assert.deepStrictEqual(result.events, []);
        assert.strictEqual(result.tokenUsage, null);
    });

    test('parseRedisOutput does not treat user OpenCode parts as assistant text', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","part":{"type":"text","text":"hidden"},"message":{"role":"user","content":"user text"}}',
        ]);

        assert.deepStrictEqual(result.events, []);
    });

    test('parseRedisOutput normalizes numeric OpenCode timestamps to strings', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","timestamp":1777939200000,"message":{"role":"assistant","content":"hi"}}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'hi', timestamp: '2026-05-05T00:00:00.000Z' },
        ]);
    });

    test('parseRedisOutput avoids duplicate OpenCode aggregate and part text', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","message":{"role":"assistant","content":"Duplicated","parts":[{"type":"text","text":"Duplicated"}]}}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'Duplicated', timestamp: result.events[0].timestamp },
        ]);
    });

    test('parseRedisOutput avoids duplicate OpenCode top-level and message text', () => {
        const result = parseRedisOutput([
            '{"type":"message","sessionID":"session-a","part":{"type":"text","text":"Duplicated"},"message":{"role":"assistant","content":"Duplicated"}}',
        ]);

        assert.deepStrictEqual(result.events, [
            { type: 'thought', content: 'Duplicated', timestamp: result.events[0].timestamp },
        ]);
    });

    test('appendClaudeUserMessageEvents omits object content from subagent summaries', () => {
        const events: Array<Record<string, unknown>> = [];
        const handled = appendClaudeUserMessageEvents(
            [
                {
                    type: 'tool_result',
                    tool_use_id: 'subagent-1',
                    content: [{ type: 'tool_result', content: { nested: true } }],
                },
            ],
            {
                timestamp: '2026-05-05T00:00:10.000Z',
                events,
                pendingSubagents: new Map([
                    ['subagent-1', {
                        toolUseId: 'subagent-1',
                        subagentType: 'explore',
                        description: 'Inspect repository state',
                        startTimestamp: '2026-05-05T00:00:00.000Z',
                    }],
                ]),
                setTodos: () => {},
            },
        );

        assert.strictEqual(handled, true);
        assert.strictEqual(events.length, 2);
        assert.deepStrictEqual(events[1], {
            type: 'subagent_completed',
            toolUseId: 'subagent-1',
            subagentType: 'explore',
            description: 'Inspect repository state',
            durationSeconds: 10,
            content: null,
            timestamp: '2026-05-05T00:00:10.000Z',
        });
    });

    test('config routes log activity for generic admin config updates', async () => {
        const savePrLabelMock = mock.fn(async (_value: string) => true);
        const redisClient = {
            set: mock.fn(async () => 'OK'),
            eval: mock.fn(async () => 1),
            publish: mock.fn(async () => 1),
            lPush: mock.fn(async () => 1),
            lTrim: mock.fn(async () => 1),
        };
        const routes = createConfigRoutes({
            redisClient: redisClient as never,
            configStore: { savePrLabel: savePrLabelMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postPrLabel({
            body: { pr_label: 'needs-review' },
            user: { username: 'alice' },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(redisClient.lPush.mock.calls.length, 1);
        const activity = JSON.parse(String(redisClient.lPush.mock.calls[0].arguments[1]));
        assert.strictEqual(activity.type, 'config_updated');
        assert.strictEqual(activity.user, 'alice');
        assert.match(activity.description, /Updated PR label/);
    });

    test('applyAgentsUpdate rejects blank supported model entries', async () => {
        const result = await applyAgentsUpdate({
            agents: [
                {
                    id: 'new-agent',
                    alias: 'new-default',
                    type: 'claude',
                    enabled: true,
                    dockerImage: 'new:image',
                    configPath: '/tmp/claude',
                    supportedModels: ['claude-sonnet-4-6', '   '],
                },
            ],
            publishConfigUpdate: async () => {},
            logActivityHelper: async () => {},
        });

        assert.strictEqual(result.status, 400);
        assert.deepStrictEqual(result.body, {
            error: "Agent 'new-agent' has invalid 'supportedModels'. Each supported model must be a non-empty string",
        });
    });

    test('postFollowupKeywords trims and deduplicates keywords', async () => {
        const saveKeywordsMock = mock.fn(async (_value: string[]) => true);
        const redisClient = {
            set: mock.fn(async () => 'OK'),
            eval: mock.fn(async () => 1),
            publish: mock.fn(async () => 1),
            lPush: mock.fn(async () => 1),
            lTrim: mock.fn(async () => 1),
        };
        const routes = createConfigRoutes({
            redisClient: redisClient as never,
            configStore: { saveFollowupKeywords: saveKeywordsMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postFollowupKeywords({
            body: { followup_keywords: ['  bug  ', 'bug', 'feature', '   '] },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(res.body, {
            success: true,
            followup_keywords: ['bug', 'feature'],
        });
        assert.deepStrictEqual(saveKeywordsMock.mock.calls[0].arguments[0], ['bug', 'feature']);
    });

    test('postFollowupKeywords rejects a false save result without publishing', async () => {
        const saveKeywordsMock = mock.fn(async (_value: string[]) => false);
        const redisClient = {
            set: mock.fn(async () => 'OK'),
            eval: mock.fn(async () => 1),
            publish: mock.fn(async () => 1),
            lPush: mock.fn(async () => 1),
            lTrim: mock.fn(async () => 1),
        };
        const routes = createConfigRoutes({
            redisClient: redisClient as never,
            configStore: { saveFollowupKeywords: saveKeywordsMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postFollowupKeywords({
            body: { followup_keywords: ['bug'] },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(res.body, {
            error: 'Configuration update was not persisted. No update notification was published.',
        });
        assert.strictEqual(redisClient.publish.mock.calls.length, 0);
        assert.strictEqual(redisClient.lPush.mock.calls.length, 0);
    });

    test('postFollowupKeywords reports committed state when publish fails after save', async () => {
        const saveKeywordsMock = mock.fn(async (_value: string[]) => true);
        const redisClient = {
            set: mock.fn(async () => 'OK'),
            eval: mock.fn(async () => 1),
            publish: mock.fn(async () => {
                throw new Error('publish failed');
            }),
            lPush: mock.fn(async () => 1),
            lTrim: mock.fn(async () => 1),
        };
        const routes = createConfigRoutes({
            redisClient: redisClient as never,
            configStore: { saveFollowupKeywords: saveKeywordsMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postFollowupKeywords({
            body: { followup_keywords: ['bug'] },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(res.body, {
            error: 'Follow-up keywords were saved, but publishing the config update notification failed. Persisted config may require a follow-up check.',
            committed: true,
        });
        assert.strictEqual(saveKeywordsMock.mock.calls.length, 1);
    });

    test('postFollowupKeywords preserves committed lock-loss warnings when the lock is lost after save', async () => {
        const redisState = new Map<string, string>();
        const saveKeywordsMock = mock.fn(async (_value: string[]) => true);
        const routes = createConfigRoutes({
            redisClient: {
                set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                    if (opts.NX && redisState.has(key)) return null;
                    redisState.set(key, value);
                    return 'OK';
                }),
                eval: mock.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
                    const [key] = options.keys;
                    const [lockValue, timeoutSeconds] = options.arguments;
                    if (timeoutSeconds === undefined) {
                        if (redisState.get(key) === lockValue) {
                            redisState.delete(key);
                            return 1;
                        }
                        return 0;
                    }
                    return redisState.get(key) === lockValue ? 1 : 0;
                }),
                publish: mock.fn(async () => {
                    redisState.set('config:keywords:lock', 'someone-else');
                    await new Promise(resolve => setTimeout(resolve, 20));
                    return 1;
                }),
                lPush: mock.fn(async () => 1),
                lTrim: mock.fn(async () => 1),
            } as never,
            configStore: { saveFollowupKeywords: saveKeywordsMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postFollowupKeywords({
            body: { followup_keywords: ['bug'] },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 409);
        assert.deepStrictEqual(res.body, {
            success: true,
            followup_keywords: ['bug'],
            warning: 'Configuration changes were committed, but the update lock was lost afterward. Verify the current configuration before retrying.',
            committed: true,
            lock_lost_after_commit: true,
        });
        assert.strictEqual(redisState.get('config:keywords:lock'), 'someone-else');
    });

    test('postFollowupKeywords preserves committed state when publish fails after lock loss', async () => {
        const redisState = new Map<string, string>();
        const saveKeywordsMock = mock.fn(async (_value: string[]) => true);
        const routes = createConfigRoutes({
            redisClient: {
                set: mock.fn(async (key: string, value: string, opts: { NX?: boolean; EX?: number }) => {
                    if (opts.NX && redisState.has(key)) return null;
                    redisState.set(key, value);
                    return 'OK';
                }),
                eval: mock.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
                    const [key] = options.keys;
                    const [lockValue, timeoutSeconds] = options.arguments;
                    if (timeoutSeconds === undefined) {
                        if (redisState.get(key) === lockValue) {
                            redisState.delete(key);
                            return 1;
                        }
                        return 0;
                    }
                    return redisState.get(key) === lockValue ? 1 : 0;
                }),
                publish: mock.fn(async () => {
                    redisState.set('config:keywords:lock', 'someone-else');
                    throw new Error('publish failed');
                }),
                lPush: mock.fn(async () => 1),
                lTrim: mock.fn(async () => 1),
            } as never,
            configStore: { saveFollowupKeywords: saveKeywordsMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postFollowupKeywords({
            body: { followup_keywords: ['bug'] },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(res.body, {
            error: 'Follow-up keywords were saved, but publishing the config update notification failed. Persisted config may require a follow-up check.',
            committed: true,
            warning: 'Configuration changes were committed, but the update lock was lost afterward. Verify the current configuration before retrying.',
            lock_lost_after_commit: true,
        });
    });

    test('postFollowupKeywords refuses to save after ownership is lost', async () => {
        const saveKeywordsMock = mock.fn(async (_value: string[]) => true);
        const routes = createConfigRoutes({
            redisClient: {
                set: mock.fn(async () => 'OK'),
                eval: mock.fn(async (_script: string, options: { arguments: string[] }) =>
                    options.arguments.length === 2 ? 0 : 1),
                publish: mock.fn(async () => 1),
                lPush: mock.fn(async () => 1),
                lTrim: mock.fn(async () => 1),
            } as never,
            configStore: { saveFollowupKeywords: saveKeywordsMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postFollowupKeywords({
            body: { followup_keywords: ['bug'] },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 409);
        assert.deepStrictEqual(res.body, {
            error: 'Configuration update lock was lost before the operation completed. Verify the current configuration before retrying.',
            lock_lost: true,
        });
        assert.strictEqual(saveKeywordsMock.mock.calls.length, 0);
    });

    test('queueResummarizationForAllRepos uses enabled raw repo names when scheduling jobs', async () => {
        const queueAdds: Array<{ repository: string }> = [];
        const queued = await queueResummarizationForAllRepos({
            deps: createQueueResummarizationDeps({
                repos: [
                    { id: '1', name: 'acme/alpha', enabled: true },
                    { id: '2', name: 'acme/beta', enabled: false },
                    { id: '3', name: 'acme/gamma', enabled: true },
                ],
                queueAdds,
            })
        });
        assert.deepStrictEqual(queued, {
            queued: 2,
            skippedCooldown: 0,
            skippedAlreadyQueued: 0,
            failedClone: 0,
        });
        assert.deepStrictEqual(queueAdds, [
            { repository: 'acme/alpha' },
            { repository: 'acme/gamma' },
        ]);
    });

    test('queueResummarizationForAllRepos reports cooldown and queued skips', async () => {
        const result = await queueResummarizationForAllRepos({
            deps: createQueueResummarizationDeps({
                repos: [
                    { id: '1', name: 'acme/alpha', enabled: true },
                    { id: '2', name: 'acme/beta', enabled: true },
                    { id: '3', name: 'acme/gamma', enabled: true },
                ],
                existingJobs: [{ data: { repository: 'acme/gamma', baseBranch: undefined } }],
                cooldownRepos: new Set(['acme/beta']),
            })
        });
        assert.deepStrictEqual(result, {
            queued: 1,
            skippedCooldown: 1,
            skippedAlreadyQueued: 1,
            failedClone: 0,
        });
    });

    function createQueueResummarizationDeps(options: {
        repos: Array<{ id: string; name: string; enabled: boolean }>;
        existingJobs?: Array<{ data: { repository: string; baseBranch?: string } }>;
        cooldownRepos?: Set<string>;
        queueAdds?: Array<{ repository: string }>;
    }) {
        return {
            loadMonitoredReposRaw: async () => options.repos,
            getAuthenticatedOctokit: async () => ({
                auth: async () => ({ token: 'test-token' }),
            } as never),
            getSummarizationCooldown: async (repoFullName: string) => (
                options.cooldownRepos?.has(repoFullName)
                    ? { repository: repoFullName, branch: 'HEAD', until: new Date(Date.now() + 60000).toISOString(), reason: 'quota-limited' }
                    : null
            ),
            ensureRepoCloned: async ({ owner, repoName }: { owner: string; repoName: string }) => `/tmp/${owner}-${repoName}`,
            fetchLatestChanges: async () => ({ success: true }),
            getRepoUrl: ({ repoOwner, repoName }: { repoOwner: string; repoName: string }) => `https://example.com/${repoOwner}/${repoName}.git`,
            getIndexingQueue: async () => ({
                getJobs: async () => options.existingJobs || [],
                add: async (_name: string, data: { repository: string }) => {
                    options.queueAdds?.push({ repository: data.repository });
                },
            } as never),
        };
    }

    test('postRepos reports committed state when publish fails after save', async () => {
        const saveReposMock = mock.fn(async () => true);
        const routes = createConfigRoutes({
            redisClient: {
                set: mock.fn(async () => 'OK'),
                publish: mock.fn(async () => {
                    throw new Error('publish failed');
                }),
                eval: mock.fn(async () => 1),
                lPush: mock.fn(async () => 1),
                lTrim: mock.fn(async () => 'OK'),
            } as never,
            configStore: {
                loadMonitoredReposRaw: async () => [],
                saveMonitoredRepos: saveReposMock,
                clearRemovedRepositoryIndexData: async () => {},
            },
            database: {
                transaction: async (callback: (trx: never) => Promise<unknown>) => callback({} as never),
            } as never,
        });
        const res = {
            setHeader() {},
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postRepos({
            body: {
                repos_to_monitor: [
                    { name: 'integry/propr', enabled: true },
                ],
            },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(res.body, {
            error: 'Repository configuration was saved, but publishing the config update notification failed. Persisted config may require a follow-up check.',
            committed: true,
        });
        assert.strictEqual(saveReposMock.mock.calls.length, 1);
    });

    test('postPrimaryProcessingLabels reports committed state when publish fails after save', async () => {
        const saveLabelsMock = mock.fn(async () => true);
        const routes = createConfigRoutes({
            redisClient: {
                set: mock.fn(async () => 'OK'),
                publish: mock.fn(async () => {
                    throw new Error('publish failed');
                }),
                eval: mock.fn(async () => 1),
                lPush: mock.fn(async () => 1),
                lTrim: mock.fn(async () => 'OK'),
            } as never,
            configStore: { savePrimaryProcessingLabels: saveLabelsMock },
        });
        const res = {
            statusCode: 200,
            body: undefined as Record<string, unknown> | undefined,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: Record<string, unknown>) {
                this.body = payload;
                return this;
            },
        };

        await routes.postPrimaryProcessingLabels({
            body: { primary_processing_labels: ['primary'] },
        } as never, res as never);

        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(res.body, {
            error: 'Primary processing labels were saved, but publishing the config update notification failed. Persisted config may require a follow-up check.',
            committed: true,
        });
        assert.strictEqual(saveLabelsMock.mock.calls.length, 1);
    });

    test('getSettings preserves intentionally empty persisted planner models', async () => {
        const loadSettingsMock = mock.fn(async () => ({
            worker_concurrency: 7,
            github_user_whitelist: ['alice'],
            analysis_model_fast: 'fast-model',
            planner_context_model: '',
            planner_generation_model: '',
        }));
        const loadAutoFollowupScoreThresholdMock = mock.fn(async () => 4);
        const loadAutoResolveMergeConflictsMock = mock.fn(async () => false);
        const loadPrReviewModelMock = mock.fn(async () => 'review-model');
        const loadUltrafixRatingGoalMock = mock.fn(async () => 7);
        const loadUltrafixMaxCyclesMock = mock.fn(async () => 5);
        const loadUltrafixPauseSecondsMock = mock.fn(async () => 60);
        const previousPlannerContextModel = process.env.PLANNER_CONTEXT_MODEL;
        const previousPlannerGenerationModel = process.env.PLANNER_GENERATION_MODEL;
        process.env.PLANNER_CONTEXT_MODEL = 'env-context';
        process.env.PLANNER_GENERATION_MODEL = 'env-generation';

        try {
            const routes = createConfigRoutes({
                redisClient: {} as never,
                configStore: {
                    loadSettings: loadSettingsMock,
                    loadModelReasoningLevel: async () => '',
                    loadAutoFollowupScoreThreshold: loadAutoFollowupScoreThresholdMock,
                    loadAutoResolveMergeConflicts: loadAutoResolveMergeConflictsMock,
                    getConfig: async <T,>(_key: string, fallback: T) => fallback,
                    loadPrReviewModel: loadPrReviewModelMock,
                    loadUltrafixRatingGoal: loadUltrafixRatingGoalMock,
                    loadUltrafixMaxCycles: loadUltrafixMaxCyclesMock,
                    loadUltrafixPauseSeconds: loadUltrafixPauseSecondsMock,
                    loadDefaultMaxCostUsd: async () => 0,
                    loadPlanUnattendedMaxIssues: async () => 25,
                    loadDefaultMaxPlanCostUsd: async () => 0,
                    loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
                },
            });
            const res = {
                payload: undefined as Record<string, unknown> | undefined,
                json(body: Record<string, unknown>) {
                    this.payload = body;
                    return this;
                },
                status(_code: number) {
                    return this;
                },
            };

            await routes.getSettings({} as never, res as never);

            assert.deepStrictEqual(res.payload, {
                default_agent_alias: undefined,
                worker_concurrency: 7,
                github_user_whitelist: ['alice'],
                analysis_model_fast: 'fast-model',
                planner_context_model: '',
                planner_generation_model: '',
                max_provider_replacements: 2,
                pr_review_prompt: '',
                pr_review_context_enabled: true,
                pr_review_context_model: '',
                pr_review_max_context_tokens: 0,
                pr_review_context_budget_percent: 100,
                epic_review_sub_pr_coverage: 'on',
                pr_review_repository_access: 'off',
                auto_followup_score_threshold: 4,
                deprecated_settings: {
                    auto_followup_score_threshold: 'Deprecated: retained for REST compatibility only; post-implementation analysis was removed and this setting has no effect.',
                },
                clean_branch_update_mode: 'off',
                auto_resolve_merge_conflicts: false,
                auto_resolve_merge_conflicts_max_attempts: 3,
                usage_tips_enabled: true,
                dashboard_summary_enabled: false,
                ultrafix_independent: false,
                followup_requires_assignment: false,
                review_status_check_enabled: true,
                plan_dependency_links_readback: true,
                epic_tracking_issue_enabled: false,
                model_reasoning_level: '',
                pr_review_model: 'review-model',
                pr_review_use_panel: false,
                ultrafix_rating_goal: 7,
                ultrafix_review_panel_size: 1,
                ultrafix_review_models: [],
                ultrafix_review_exclude_author: true,
                ultrafix_max_cycles: 5,
                ultrafix_pause_seconds: 60,
                ultrafix_stall_limit: 4,
                ultrafix_validation: 'on_stall',
                default_max_cost_usd: 0,
                plan_unattended_max_issues: 25,
                default_max_plan_cost_usd: 0,
                agent_run_usage_pause_percent: 90,
                automation_unproductive_run_threshold: 3,
                ultrafix_ci_wait_timeout_ms: 7200000,
                goal_question_max_wait_ms: 86400000,
                ultrafix_escalation_enabled: false,
                ultrafix_escalation_models: [],
                ultrafix_escalation_patience: 3,
                ultrafix_escalation_max_reasoning_levels: 2,
                ...DEFAULT_WATCHDOG_SETTINGS_RESPONSE,
            });
        } finally {
            if (previousPlannerContextModel === undefined) {
                delete process.env.PLANNER_CONTEXT_MODEL;
            } else {
                process.env.PLANNER_CONTEXT_MODEL = previousPlannerContextModel;
            }
            if (previousPlannerGenerationModel === undefined) {
                delete process.env.PLANNER_GENERATION_MODEL;
            } else {
                process.env.PLANNER_GENERATION_MODEL = previousPlannerGenerationModel;
            }
        }
    });
});

describe('plan_unattended_max_issues setting', () => {
    test('accepts integers from 0 (no limit) to 1000 and rejects anything else', async () => {
        const { extractSettingSaves } = await import('../packages/api/routes/configSettings.ts');
        for (const value of [0, 25, 1000]) {
            const result = await extractSettingSaves({ plan_unattended_max_issues: value });
            assert.strictEqual(result.error, undefined);
            assert.strictEqual(result.normalized.plan_unattended_max_issues, value);
            assert.deepStrictEqual(result.saves, [{ name: 'plan_unattended_max_issues' }]);
        }
        for (const value of [-1, 1001, 2.5, 'many', null]) {
            assert.match((await extractSettingSaves({ plan_unattended_max_issues: value })).error ?? '', /plan_unattended_max_issues must be an integer from 0 \(no limit\) to 1000/, String(value));
        }
    });
});

describe('default_max_plan_cost_usd setting', () => {
    test('accepts amounts from 0 (no ceiling) to the cap maximum and rejects anything else', async () => {
        const { extractSettingSaves } = await import('../packages/api/routes/configSettings.ts');
        for (const value of [0, 12.5, 100000]) {
            const result = await extractSettingSaves({ default_max_plan_cost_usd: value });
            assert.strictEqual(result.error, undefined);
            assert.strictEqual(result.normalized.default_max_plan_cost_usd, value);
            assert.deepStrictEqual(result.saves, [{ name: 'default_max_plan_cost_usd' }]);
        }
        for (const value of [-1, 100001, 'many']) {
            assert.match((await extractSettingSaves({ default_max_plan_cost_usd: value })).error ?? '', /default_max_plan_cost_usd must be a number from 0 \(no ceiling\)/, String(value));
        }
    });
});
