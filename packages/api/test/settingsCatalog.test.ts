import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { DASHBOARD_AI_ACTIVITY_AVAILABLE } from '@propr/shared';
import { z } from 'zod';
import { closeConnection } from '@propr/core';
import type { McpPrincipal } from '../mcp/policy.js';
import { loadDocsIndex } from '../mcp/docsIndex.js';
import { SETTINGS_CATALOG } from '../mcp/settingsCatalog.js';
import { createToolCatalog, type McpTool, type ToolDeps } from '../mcp/tools.js';
import { renderSettingsLocations } from '../../../scripts/generate-settings-docs.mjs';

after(() => closeConnection());

const deps = {
  db: {} as never,
  taskQueue: {} as never,
  redisClient: {} as never,
  runtimeBuildQueue: {} as never,
  policy: {
    config: { instanceId: 'settings-catalog-test', origin: 'https://instance.example' },
    requireScope: () => undefined,
    requirePermission: () => undefined,
  },
} as unknown as ToolDeps;

const catalog = createToolCatalog(deps);
const principal = {
  user: { id: 'catalog-user', username: 'catalog-user' }, scopes: ['read'],
  authorization: { role: 'member', source: 'local', permissions: [] },
  grant: { id: 'catalog-grant', repositories: [] },
} as unknown as McpPrincipal;

function namedTool(name: string): McpTool {
  const found = catalog.find(tool => tool.name === name);
  assert.ok(found, `${name} is registered`);
  return found;
}

async function findSetting(query: string) {
  const tool = namedTool('find_setting');
  const result = await tool.run({ principal, args: tool.schema.parse({ query }) });
  assert.equal(result.status, 200);
  return result.data as { matches: Array<Record<string, any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test('settings catalog MCP references and configuration-tool coverage do not drift', () => {
  const toolNames = new Set(catalog.map(tool => tool.name));
  for (const entry of SETTINGS_CATALOG) {
    for (const name of [entry.mcp?.read, entry.mcp?.write].filter(Boolean)) {
      assert.ok(toolNames.has(name!), `${entry.id} references missing tool ${name}`);
    }
  }

  const configurationTool = /^(get|update)_.*(settings|configuration|keywords|labels|label|tag|policy|agent)$/;
  // Tools that act on one pull request (e.g. update_pull_request_labels) are not settings.
  const pullRequestAction = /_pull_request_/;
  const settingsTools = catalog.filter(candidate => configurationTool.test(candidate.name) && !pullRequestAction.test(candidate.name));
  assert.ok(settingsTools.length > 0, 'configuration-tool heuristic still matches settings tools');
  for (const tool of settingsTools) {
    assert.ok(
      SETTINGS_CATALOG.some(entry => entry.mcp?.read === tool.name || entry.mcp?.write === tool.name),
      `${tool.name} must appear in SETTINGS_CATALOG`,
    );
  }
});

test('settings catalog documentation paths exist in the bundled docs index', async () => {
  const index = await loadDocsIndex();
  for (const path of new Set(SETTINGS_CATALOG.map(entry => entry.docs).filter(Boolean))) {
    assert.ok(index.byPath.has(path!), `${path} must exist in the docs index`);
  }
});

test('generated settings locations page is current', async () => {
  const committed = await readFile(new URL('../../../docs/docs/operations/settings-locations.md', import.meta.url), 'utf8');
  assert.equal(committed, renderSettingsLocations());
});

test('workflow catalog commands use the CLI additional-config keys', () => {
  const commands = Object.fromEntries(SETTINGS_CATALOG
    .filter(entry => entry.id.startsWith('workflow.'))
    .map(entry => [entry.id, entry.cli]));
  assert.equal(commands['workflow.pr_label'], 'propr setting update pr-label <label>');
  assert.equal(commands['workflow.ai_primary_tag'], 'propr setting update ai-primary-tag <tag>');
  assert.equal(commands['workflow.primary_processing_labels'], 'propr setting update primary-processing-labels <csv>');
  assert.equal(commands['workflow.followup_keywords'], 'propr setting update followup-keywords <csv>');
});

test('find_setting ranks aliases and environment names and explains access', async () => {
  const bots = await findSetting('bot whitelist');
  assert.equal(bots.matches[0].id, 'trigger.bot_allowlist');
  assert.equal(bots.matches[0].mcp.write, 'update_trigger_access_configuration');
  assert.equal(bots.matches[0].ui, 'Settings → Workflow & PR rules → GitHub trigger whitelist');
  assert.match(bots.matches[0].howToChange, /requires instance\.manage_settings/);

  const timeout = await findSetting('CODEX_TIMEOUT_MS');
  assert.equal(timeout.matches[0].id, 'agents.timeouts');
  assert.equal(timeout.matches[0].mcpStatus, 'environment_only');
  assert.equal(timeout.matches[0].restartRequired, true);
  assert.equal(timeout.matches[0].docs, 'operations/configuration-reference');
  assert.equal(timeout.matches[0].howToChange, 'Change CODEX_TIMEOUT_MS in the deployment environment and restart ProPR.');
  assert.doesNotMatch(timeout.matches[0].howToChange, /CLAUDE_TIMEOUT_MS|ANTIGRAVITY_TIMEOUT_MS|OPENCODE_TIMEOUT_MS|VIBE_TIMEOUT_MS|PI_TIMEOUT_MS/);

  const timeoutGroup = await findSetting('agent task timeouts');
  assert.equal(timeoutGroup.matches[0].id, 'agents.timeouts');
  assert.equal(
    timeoutGroup.matches[0].howToChange,
    'Configure the applicable deployment environment variables separately: CLAUDE_TIMEOUT_MS, CODEX_TIMEOUT_MS, ANTIGRAVITY_TIMEOUT_MS, OPENCODE_TIMEOUT_MS, VIBE_TIMEOUT_MS, PI_TIMEOUT_MS; then restart ProPR.',
  );
  assert.doesNotMatch(timeoutGroup.matches[0].howToChange, / or /);

  const pi = await findSetting('PI_CONFIG_PATH');
  assert.equal(pi.matches[0].id, 'agents.pi');
  assert.equal(pi.matches[0].mcpStatus, 'environment_only');
  const piHost = await findSetting('HOST_PI_DIR');
  assert.equal(piHost.matches[0].id, 'agents.host_credentials');

  const redisPort = await findSetting('REDIS_PORT');
  assert.equal(redisPort.matches[0].id, 'queue.redis');
  assert.equal(redisPort.matches[0].howToChange, 'Change REDIS_PORT in the deployment environment and restart ProPR.');
  assert.doesNotMatch(redisPort.matches[0].howToChange, /REDIS_HOST/);

  const redisGroup = await findSetting('Redis queue connection');
  assert.equal(redisGroup.matches[0].id, 'queue.redis');
  assert.equal(
    redisGroup.matches[0].howToChange,
    'Configure the applicable deployment environment variables separately: REDIS_HOST, REDIS_PORT; then restart ProPR.',
  );

  const preview = await findSetting('visual preview token');
  assert.equal(preview.matches[0].id, 'credentials.visual_preview_token');
  assert.equal(preview.matches[0].mcpStatus, 'browser_only');
  assert.match(preview.matches[0].howToChange, /credential entry/);
  assert.match(preview.matches[0].howToChange, /Settings → Integrations & MCP → Visual previews/);

  const directAgent = await findSetting('direct agents');
  assert.equal(directAgent.matches[0].id, 'agents.configuration');
  assert.equal(directAgent.matches[0].mcp.write, 'update_agent_configuration');

  const syntheticAgent = await findSetting('synthetic agents');
  assert.equal(syntheticAgent.matches[0].id, 'agents.synthetic_configuration');
  assert.equal(syntheticAgent.matches[0].mcp.write, 'update_synthetic_agent');
  assert.match(syntheticAgent.matches[0].howToChange, /with update_synthetic_agent/);

  const followupKeywords = await findSetting('follow-up keywords');
  assert.equal(followupKeywords.matches[0].id, 'workflow.followup_keywords');
  assert.match(followupKeywords.matches[0].howToChange, /`propr setting update followup-keywords <csv>`/);
});

test('fast analysis model describes the review context scout', () => {
  const entry = SETTINGS_CATALOG.find(setting => setting.id === 'models.analysis_model_fast');
  assert.equal(entry?.label, 'Fast analysis model');
  assert.equal(entry?.description, 'Used by /review to gather repository context before the review.');
  assert.equal(entry?.env, undefined);
  assert.ok(!SETTINGS_CATALOG.some(setting => setting.id === 'automation.auto_followup_score_threshold'));
});

test('find_setting returns the instance default and the repository override for merge conflicts', async () => {
  const ids = (await findSetting('merge conflicts')).matches.map(match => match.id);
  assert.ok(ids.includes('automation.auto_resolve_merge_conflicts'), ids.join(', '));
  assert.ok(ids.includes('repository.auto_resolve_merge_conflicts'), ids.join(', '));
  const repository = SETTINGS_CATALOG.find(entry => entry.id === 'repository.auto_resolve_merge_conflicts');
  assert.deepEqual(repository?.mcp, { read: 'get_repository_configuration', write: 'update_repository_configuration' });
  const instance = SETTINGS_CATALOG.find(entry => entry.id === 'automation.auto_resolve_merge_conflicts');
  assert.match(instance?.label ?? '', /default/i);
  const maxAttemptsIds = (await findSetting('merge conflict attempt limit')).matches.map(match => match.id);
  assert.ok(maxAttemptsIds.includes('automation.auto_resolve_merge_conflicts_max_attempts'), maxAttemptsIds.join(', '));
});

test('find_setting finds held follow-ups, the extension library and the 0.9.2 settings with their locations', async () => {
  const first = async (query: string) => (await findSetting(query)).matches[0];

  for (const query of ['held follow-up', 'Held follow-ups', 'maintenance', 'handoff']) {
    const held = await first(query);
    assert.equal(held?.id, 'maintenance.held_followups', query);
    assert.equal(held.ui, 'Settings → Maintenance → Held follow-ups');
    assert.equal(held.mcp.read, 'list_followup_handoffs');
  }

  for (const query of ['extensions library', 'mcp servers skills extensions', 'Skills & MCP servers']) {
    const library = await first(query);
    assert.equal(library?.id, 'agents.extension_library', query);
    assert.equal(library.ui, 'Settings → Agent extensions & packages → Skills & MCP servers');
    assert.match(library.howToChange, /Settings → Agent extensions & packages → Skills & MCP servers/);
  }

  const pause = await first('pause when unproductive');
  assert.equal(pause?.id, 'automations.pause_when_unproductive');
  assert.match(pause.ui, /^Automations → .* → Schedule/);

  const ceilings = await first('per-agent concurrency ceilings');
  assert.equal(ceilings?.id, 'agents.run_admission');
  assert.ok(ceilings.env.includes('PROPR_AGENT_RUN_ALIAS_LIMITS'));

  const expectations: Array<[string, string, string]> = [
    ['ultrafix_independent', 'automation.ultrafix_independent', 'ultrafix_independent'],
    ['cost anomaly alerts', 'cost.token_outlier_multiplier', 'token_outlier_multiplier'],
    ['usage pause percent', 'agents.usage_pause_percent', 'agent_run_usage_pause_percent'],
    ['unproductive run threshold', 'agents.unproductive_run_threshold', 'automation_unproductive_run_threshold'],
  ];
  for (const [query, id, key] of expectations) {
    const match = await first(query);
    assert.equal(match?.id, id, query);
    // No Settings page control exists for these; the match says so instead of omitting a location.
    assert.equal(match.ui, undefined);
    assert.match(match.reason, /Not in the Settings UI/);
    assert.equal(match.cli, `propr setting update ${key} <value>`);
    assert.match(match.howToChange, /update_execution_settings/);
  }
});

test('find_setting describes the Dashboard AI preference without pointing at a hidden control', async () => {
  const match = (await findSetting('dashboard_summary_enabled')).matches[0];
  assert.equal(match.id, 'models.dashboard_summary_enabled');
  assert.equal(match.mcpStatus, 'read_write');
  assert.deepEqual(match.mcp, { read: 'get_execution_settings', write: 'update_execution_settings' });
  assert.equal(match.cli, 'propr setting update dashboard_summary_enabled <value>');
  assert.match(match.howToChange, /requires instance\.manage_settings/);
  if (DASHBOARD_AI_ACTIVITY_AVAILABLE) {
    assert.equal(match.ui, 'Settings → Experimental → Opt-in features');
    assert.equal(match.description, 'Experimental; off by default. Shows an AI activity summary above the dashboard, generated by the summarization model.');
    assert.equal(match.reason, 'Experimental; off by default. Each summary update is an LLM call on the summarization model.');
  } else {
    assert.equal(match.ui, undefined);
    assert.doesNotMatch(match.howToChange, /Settings → Experimental/);
    assert.match(match.description, /paused.*only saves the preference.*does not show summaries or make LLM calls/i);
    assert.match(match.reason, /Paused.*Saves the preference only; no summaries or LLM calls/);
  }
});

test('MCP execution settings describes a paused release but retains the optional Boolean and access policy', () => {
  const tool = namedTool('update_execution_settings');
  const args = (settings: Record<string, unknown>) => ({ idempotencyKey: 'settings-catalog-fixture', settings });
  const schema = z.toJSONSchema(tool.schema, { io: 'input', unrepresentable: 'any' }) as {
    properties: { settings: { properties: Record<string, { type: string; description: string }>; required?: string[] } };
  };
  const settings = schema.properties.settings;
  const prop = settings.properties.dashboard_summary_enabled;
  assert.equal(prop.type, 'boolean');
  assert.ok(!settings.required?.includes('dashboard_summary_enabled'));
  assert.ok(tool.schema.safeParse(args({})).success);
  for (const value of [true, false]) assert.ok(tool.schema.safeParse(args({ dashboard_summary_enabled: value })).success);
  for (const value of [null, 'true', 1]) assert.equal(tool.schema.safeParse(args({ dashboard_summary_enabled: value })).success, false);
  assert.equal(tool.scope, 'manage');
  assert.equal(tool.permission, 'instance.manage_settings');
  if (DASHBOARD_AI_ACTIVITY_AVAILABLE) {
    assert.equal(prop.description, 'Experimental dashboard AI activity summary; off unless set to true. Each update is an LLM call on the summarization model.');
  } else {
    assert.match(prop.description, /paused.*only saves the preference.*does not show summaries or make LLM calls/i);
  }
});

test('find_setting returns nothing for queries without a matchable term', async () => {
  for (const query of ['%%', '--', '?!', '日本語？！', 'настройка...', '設定 worker', 'zzzzqqqq', 'worker zzzzqqqq']) {
    assert.deepEqual((await findSetting(query)).matches, [], query);
  }
  assert.equal((await findSetting('worker')).matches[0]?.id, 'automation.worker_concurrency');
  assert.equal((await findSetting('Wörker concurrency')).matches[0]?.id, 'automation.worker_concurrency');
});

test('planner peer review settings have catalog entries and accept matching CLI and MCP values', async () => {
  const { parseSettingValue } = await import('../../cli/src/api/settings.js');
  const settings = {
    planner_peer_review_enabled: parseSettingValue('planner_peer_review_enabled', 'true'),
    planner_peer_review_models: parseSettingValue('planner_peer_review_models', '["reviewer:model"]'),
    planner_peer_review_panel_size: parseSettingValue('planner_peer_review_panel_size', '5'),
    planner_peer_review_max_cycles: parseSettingValue('planner_peer_review_max_cycles', '3'),
  };
  assert.deepEqual(settings, { planner_peer_review_enabled: true, planner_peer_review_models: ['reviewer:model'],
    planner_peer_review_panel_size: 5, planner_peer_review_max_cycles: 3 });
  const tool = namedTool('update_execution_settings');
  for (const key of Object.keys(settings)) assert.ok(SETTINGS_CATALOG.some(entry => entry.aliases.includes(key)));
  assert.ok(tool.schema.safeParse({ idempotencyKey: 'peer-review', settings }).success);
  assert.ok(!tool.schema.safeParse({ idempotencyKey: 'peer-review', settings: { planner_peer_review_max_cycles: 4 } }).success);
  assert.throws(() => parseSettingValue('planner_peer_review_panel_size', '6'));
  assert.throws(() => parseSettingValue('planner_peer_review_max_cycles', '2.5'));
  assert.equal(namedTool('peer_review_plan').scope, 'plan');
});
