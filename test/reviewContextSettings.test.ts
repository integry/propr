import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { validateAgentNetworkSetting } from '../packages/core/src/network/networkPolicy.js';

await mock.module('@propr/core', {
    namedExports: {
        AGENT_RUN_USAGE_PAUSE_PERCENT_MIN: 50,
        AGENT_RUN_USAGE_PAUSE_PERCENT_MAX: 100,
        MAX_PLAN_UNATTENDED_MAX_ISSUES: 1000,
        AGENT_TYPES: [],
        db: {},
        toProprOpenCodeModelId: (model: string) => model,
        validateAgentType: () => ({ ok: false, error: 'not used by this test' }),
        validateModelReasoningLevel: () => ({ valid: true, value: '' }),
        validateAgentNetworkSetting,
        validatePrReviewModelValue: async (model: string) => model.includes(' ')
            ? { valid: false, error: 'pr_review_model contains invalid characters' }
            : { valid: true },
    },
});

const { saveSettingsWithRollback } = await import('../packages/api/routes/configRoutesSettings.js');

const unusedDependencies = {
    publishConfigUpdate: async () => undefined,
    configStore: {} as never,
    database: {} as never,
};

describe('PR review context setting validation', () => {
    test('rejects a non-boolean enable switch before persistence', async () => {
        const result = await saveSettingsWithRollback({
            settings: { pr_review_context_enabled: 'false' },
            ...unusedDependencies,
        });
        assert.equal(result.status, 400);
        assert.equal(result.body.error, 'pr_review_context_enabled must be a boolean');
    });

    test('rejects an unsafe explicit context limit before persistence', async () => {
        const result = await saveSettingsWithRollback({
            settings: { pr_review_max_context_tokens: 9999 },
            ...unusedDependencies,
        });
        assert.equal(result.status, 400);
        assert.match(String(result.body.error), /must be 0 \(no legacy cap\)/);
    });

    for (const invalid of [0, 5, 15, 110, 50.5, '50', null]) {
        test(`rejects review context budget percentage ${JSON.stringify(invalid)} before persistence`, async () => {
            const result = await saveSettingsWithRollback({
                settings: { pr_review_context_budget_percent: invalid },
                ...unusedDependencies,
            });
            assert.equal(result.status, 400);
            assert.match(String(result.body.error), /pr_review_context_budget_percent must be one of 10, 20, 30, 40, 50, 60, 70, 80, 90, 100/);
        });
    }

    for (const invalid of ['sometimes', 'OFF', '', true, 1, null]) {
        test(`rejects review repository access ${JSON.stringify(invalid)} before persistence`, async () => {
            const result = await saveSettingsWithRollback({
                settings: { pr_review_repository_access: invalid },
                ...unusedDependencies,
            });
            assert.equal(result.status, 400);
            assert.equal(result.body.error, 'pr_review_repository_access must be one of off, partial, always');
        });
    }

    test('reads a missing or unreadable review repository access setting as off', async () => {
        const { reviewContextBudgetSettingsResponse } = await import('../packages/api/routes/configRoutesSettings.js');
        assert.equal(reviewContextBudgetSettingsResponse({}).pr_review_repository_access, 'off');
        assert.equal(reviewContextBudgetSettingsResponse({ pr_review_repository_access: 'maybe' }).pr_review_repository_access, 'off');
        assert.equal(reviewContextBudgetSettingsResponse({ pr_review_repository_access: 'partial' }).pr_review_repository_access, 'partial');
    });

    test('epic sub-review setting defaults on; invalid and legacy values cannot opt in', async () => {
        const { reviewContextBudgetSettingsResponse: read } = await import('../packages/api/routes/configRoutesSettings.js');
        assert.equal(read({}).epic_review_sub_pr_coverage, 'on');
        for (const invalid of [null, true, ['on'], 'maybe']) {
            assert.equal(read({ epic_review_sub_pr_coverage: invalid }).epic_review_sub_pr_coverage, 'off');
            const result = await saveSettingsWithRollback({ settings: { epic_review_sub_pr_coverage: invalid }, ...unusedDependencies });
            assert.equal(result.status, 400);
        }
        assert.equal(read({ epic_review_sub_pr_coverage: 'off' }).epic_review_sub_pr_coverage, 'off');
    });

    test('reports context-scout model validation errors using the context setting name', async () => {
        const result = await saveSettingsWithRollback({
            settings: { pr_review_context_model: 'invalid model' },
            ...unusedDependencies,
        });
        assert.equal(result.status, 400);
        assert.match(String(result.body.error), /pr_review_context_model contains invalid characters/);
    });
});
