import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { triggerSummarizationReindexAll } from "./settings.js";
import type { ApiClient } from "./client.js";

test("triggerSummarizationReindexAll posts ignoreCooldown body", async () => {
  const calls: Array<{ endpoint: string; options?: unknown }> = [];
  const client = {
    async post(endpoint: string, options?: unknown) {
      calls.push({ endpoint, options });
      return {
        data: {
          success: true,
          repositoriesQueued: 1,
          repositoriesSkippedCooldown: 0,
          repositoriesSkippedAlreadyQueued: 0,
          repositoriesFailedClone: 0,
          ignoreCooldown: true,
        },
        status: 200,
        headers: new Headers(),
      };
    },
  } as unknown as ApiClient;

  await triggerSummarizationReindexAll(true, client);

  assert.deepEqual(calls, [{
    endpoint: "/api/config/summarization/reindex-all",
    options: { body: { ignoreCooldown: true } },
  }]);
});

test('dashboard_summary_enabled accepts booleans only', async () => {
  const { parseSettingValue, VALID_SETTING_KEYS } = await import('./settings.js');
  assert.ok(VALID_SETTING_KEYS.includes('dashboard_summary_enabled'));
  assert.equal(parseSettingValue('dashboard_summary_enabled', 'false'), false);
  assert.equal(parseSettingValue('dashboard_summary_enabled', 'true'), true);
  assert.throws(() => parseSettingValue('dashboard_summary_enabled', 'yes'), /true.*false/);
});

test('review_status_check_enabled accepts booleans only', async () => {
  const { parseSettingValue, VALID_SETTING_KEYS } = await import('./settings.js');
  assert.ok(VALID_SETTING_KEYS.includes('review_status_check_enabled'));
  assert.equal(parseSettingValue('review_status_check_enabled', 'false'), false);
  assert.equal(parseSettingValue('review_status_check_enabled', 'TRUE'), true);
  assert.throws(() => parseSettingValue('review_status_check_enabled', 'off'), /review_status_check_enabled: must be "true" or "false"/);
});

test('epic sub-review setting accepts only on or off', async () => {
  const { VALID_SETTING_KEYS, parseSettingValue } = await import('./settings.js');
  assert.ok(VALID_SETTING_KEYS.includes('epic_review_sub_pr_coverage'));
  assert.equal(parseSettingValue('epic_review_sub_pr_coverage', 'Off'), 'off');
  assert.equal(parseSettingValue('epic_review_sub_pr_coverage', 'on'), 'on');
  assert.throws(() => parseSettingValue('epic_review_sub_pr_coverage', 'partial'), /on or off/);
});

test('pr_review_repository_access accepts off, partial and always only', async () => {
  const { parseSettingValue, VALID_SETTING_KEYS } = await import('./settings.js');
  assert.ok(VALID_SETTING_KEYS.includes('pr_review_repository_access'));
  assert.equal(parseSettingValue('pr_review_repository_access', 'off'), 'off');
  assert.equal(parseSettingValue('pr_review_repository_access', 'Partial'), 'partial');
  assert.equal(parseSettingValue('pr_review_repository_access', ' always '), 'always');
  for (const value of ['', 'on', 'true', 'sometimes']) {
    assert.throws(() => parseSettingValue('pr_review_repository_access', value), /pr_review_repository_access: must be one of off, partial, always/);
  }
});

test('followup_requires_assignment accepts booleans only', async () => {
  const { parseSettingValue, VALID_SETTING_KEYS } = await import('./settings.js');
  assert.ok(VALID_SETTING_KEYS.includes('followup_requires_assignment'));
  assert.equal(parseSettingValue('followup_requires_assignment', 'true'), true);
  assert.equal(parseSettingValue('followup_requires_assignment', 'FALSE'), false);
  for (const value of ['1', '0', 'yes', '']) {
    assert.throws(() => parseSettingValue('followup_requires_assignment', value), /followup_requires_assignment: must be "true" or "false"/);
  }
});

test('goal_question_max_wait_ms accepts whole milliseconds of at least one minute', async () => {
  const { parseSettingValue, VALID_SETTING_KEYS } = await import('./settings.js');
  assert.ok(VALID_SETTING_KEYS.includes('goal_question_max_wait_ms'));
  assert.equal(parseSettingValue('goal_question_max_wait_ms', '86400000'), 86_400_000);
  assert.equal(parseSettingValue('goal_question_max_wait_ms', '60000'), 60_000);
  for (const value of ['59999', '-1', '1.5', 'one day', '']) {
    assert.throws(() => parseSettingValue('goal_question_max_wait_ms', value), /at least 60000/);
  }
});

test('legacy threshold and response deprecation metadata are not writable CLI setting keys', async () => {
  const { isValidSettingKey } = await import('./settings.js');
  assert.equal(isValidSettingKey('auto_followup_score_threshold'), false);
  assert.equal(isValidSettingKey('deprecated_settings'), false);
});

test('usage pause percent and unproductive-run threshold are readable and writable keys with the API ranges', async () => {
  const { isValidSettingKey, parseSettingValue } = await import('./settings.js');
  assert.equal(isValidSettingKey('agent_run_usage_pause_percent'), true);
  assert.equal(isValidSettingKey('automation_unproductive_run_threshold'), true);

  assert.equal(parseSettingValue('agent_run_usage_pause_percent', '50'), 50);
  assert.equal(parseSettingValue('agent_run_usage_pause_percent', '100'), 100);
  assert.equal(parseSettingValue('agent_run_usage_pause_percent', ' 80 '), 80);
  for (const value of ['49', '101', '80.5', '80%', 'eighty', '', '-90']) {
    assert.throws(() => parseSettingValue('agent_run_usage_pause_percent', value), /agent_run_usage_pause_percent: must be an integer from 50 to 100/);
  }

  assert.equal(parseSettingValue('automation_unproductive_run_threshold', '1'), 1);
  assert.equal(parseSettingValue('automation_unproductive_run_threshold', '50'), 50);
  for (const value of ['0', '51', '2.5', 'three', '']) {
    assert.throws(() => parseSettingValue('automation_unproductive_run_threshold', value), /automation_unproductive_run_threshold: must be an integer from 1 to 50/);
  }

  assert.equal(isValidSettingKey('auto_resolve_merge_conflicts_max_attempts'), true);
  assert.equal(parseSettingValue('auto_resolve_merge_conflicts_max_attempts', '1'), 1);
  assert.equal(parseSettingValue('auto_resolve_merge_conflicts_max_attempts', '6'), 6);
  assert.equal(parseSettingValue('auto_resolve_merge_conflicts_max_attempts', '50'), 50);
  for (const value of ['0', '51', '2.5', 'six', '', '-3']) {
    assert.throws(() => parseSettingValue('auto_resolve_merge_conflicts_max_attempts', value), /auto_resolve_merge_conflicts_max_attempts: must be an integer from 1 to 50/);
  }
});

test('unattended plan issue limit accepts 0 (no limit) through 1000', async () => {
  const { isValidSettingKey, parseSettingValue } = await import('./settings.js');
  assert.equal(isValidSettingKey('plan_unattended_max_issues'), true);
  assert.equal(parseSettingValue('plan_unattended_max_issues', '0'), 0);
  assert.equal(parseSettingValue('plan_unattended_max_issues', ' 25 '), 25);
  assert.equal(parseSettingValue('plan_unattended_max_issues', '1000'), 1000);
  for (const value of ['-1', '1001', '2.5', 'many', '']) {
    assert.throws(() => parseSettingValue('plan_unattended_max_issues', value), /plan_unattended_max_issues: must be an integer from 0 to 1000/);
  }
});

test('every scalar setting the API saves is a CLI setting key', async () => {
  const { isValidSettingKey } = await import('./settings.js');
  const source = await readFile(new URL('../../../api/routes/configHelpers.ts', import.meta.url), 'utf8');
  const block = source.match(/SPECIALIZED_SETTING_NAMES = \[([\s\S]*?)\] as const/);
  assert.ok(block, 'SPECIALIZED_SETTING_NAMES is still declared in configHelpers.ts');
  const names = [...block[1].matchAll(/'([a-z0-9_]+)'/g)].map(match => match[1])
    .filter(name => name !== 'auto_followup_score_threshold');
  assert.ok(names.includes('agent_run_usage_pause_percent'));
  for (const name of names) assert.equal(isValidSettingKey(name), true, `${name} must be a CLI setting key`);
});

test('default plan spend ceiling accepts a USD amount from 0 (no ceiling) to 100000', async () => {
  const { isValidSettingKey, parseSettingValue } = await import('./settings.js');
  assert.equal(isValidSettingKey('default_max_plan_cost_usd'), true);
  assert.equal(parseSettingValue('default_max_plan_cost_usd', '0'), 0);
  assert.equal(parseSettingValue('default_max_plan_cost_usd', '$12.50'), 12.5);
  for (const value of ['-1', '100001', 'many']) {
    assert.throws(() => parseSettingValue('default_max_plan_cost_usd', value), /default_max_plan_cost_usd: must be a USD amount from 0 \(no ceiling\) to 100000/);
  }
});

test('list settings accept comma-separated or JSON values, rejecting invalid JSON lists', async () => {
  const { parseSettingValue } = await import('./settings.js');
  for (const key of ['github_user_whitelist', 'ultrafix_escalation_models'] as const) {
    assert.deepEqual(parseSettingValue(key, ' a, b '), ['a', 'b']);
    assert.deepEqual(parseSettingValue(key, '["a", "b"]'), ['a', 'b']);
    assert.throws(() => parseSettingValue(key, '[1]'));
  }
});
