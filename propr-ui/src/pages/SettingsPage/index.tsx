import { DASHBOARD_AI_ACTIVITY_AVAILABLE } from '@propr/shared';
import { UsageTipsSettingsSection } from './UsageTipsSettingsSection';
import React from 'react';
import { PageHeading } from '../../components/ui/PageHeading';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import WorkflowSettingsSection from './WorkflowSettingsSection';
import UltrafixSettingsSection from './UltrafixSettingsSection';
import AgentWatchdogSettingsSection from './AgentWatchdogSettingsSection';
import AgentNetworkSettingsSection from './AgentNetworkSettingsSection';
import AIModelSelectionSection from './AIModelSelectionSection';
import PrLabelSection from './PrLabelSection';
import TagListSection from './TagListSection';
import KnowledgeBaseSection from './KnowledgeBaseSection';
import AgentTankSection from './AgentTankSection';
import { useSettingsState } from './useSettingsState';
import { useDemoMode } from '../../contexts/DemoModeContext';
import { useCurrentUser, userHasPermission } from '../../contexts/AuthContext';
import NotificationSettingsSection from './NotificationSettingsSection';
import DesktopNotificationSettingsSection from './DesktopNotificationSettingsSection';
import VoiceSettingsSection from './VoiceSettingsSection';
import ExperimentalSettingsSection from './ExperimentalSettingsSection';
import { useDesktop } from '../../desktop/DesktopContext';
import SettingsNavigation, { type SettingsNavigationSection } from './SettingsNavigation';
import McpServerSection from './McpServerSection';
import { useSettingsCategoryRoute } from './useSettingsCategoryRoute';
import { aboutSections, agentExtensionSections, agentRuntimeSections, idleShutdownSections, maintenanceSections, runnersSections, settingsDataSections } from './settingsDataSections';
import SettingsSaveStatusBar from './SettingsSaveStatusBar';

const AdminSettingsPage: React.FC = () => {
  const { isDemoMode } = useDemoMode();
  const desktop = useDesktop();
  const categoryRoute = useSettingsCategoryRoute();
  const user = useCurrentUser();

  const {
    loading, saveStatus, globalError,
    settings,
    prLabel,
    whitelist, newWhitelistItem,
    primaryLabels, newPrimaryLabel,
    keywords, newKeyword,
    ignoreKeywords, newIgnoreKeyword,
    agents, catalogAgents,
    summarizationSettings,
    isReindexing,
    agentTankSettings,
    agentTankAvailable, agentTankUnavailableReason, agentTankCheckingStatus,
    setSettings, setSettingDraft,
    setPrLabel,
    setNewWhitelistItem,
    setNewPrimaryLabel,
    setNewKeyword,
    setNewIgnoreKeyword,
    triggerSettingsSave,
    handleModelSelectionChange,
    handleEscalationModelsChange,
    handleReviewPanelModelsChange,
    handleReviewContextEnabledChange,
    handleAgentRunSettingChange,
    handleReviewContextBudgetPercentCommit,
    handleRemoveLegacyReviewCap,
    addWhitelistItems, removeWhitelistItem,
    addPrimaryLabels, removePrimaryLabel,
    addKeywords, removeKeyword,
    addIgnoreKeywords, removeIgnoreKeyword,
    handleSummarizationChange,
    handleSummarizationModelChange,
    handleSummarizationFallbackModelChange,
    handleDefaultAgentChange,
    handleReindexAll,
    handleAgentTankChange,
    handleDashboardSummaryChange,
    savePrLabelOnly
  } = useSettingsState();

  const handleGeneralSettingChange = (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const settingName = event.target.name;
    let value: string | number | boolean;
    const numericFields = ['max_provider_replacements', 'ultrafix_escalation_patience', 'ultrafix_escalation_max_reasoning_levels', 'ultrafix_review_panel_size', 'ultrafix_rating_goal', 'ultrafix_max_cycles', 'ultrafix_pause_seconds', 'ultrafix_stall_limit'];
    if (numericFields.includes(settingName)) {
      const raw = event.target.value;
      // Only accept strings that are strictly integer digits (with optional leading minus)
      // to avoid silent coercion of values like "1e6" or "2.5".
      if (raw === '' || !/^-?\d+$/.test(raw)) return;
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed)) return;
      value = parsed;
    } else if (settingName === 'pr_review_use_panel' || settingName === 'ultrafix_escalation_enabled' || settingName === 'ultrafix_review_exclude_author' || settingName === 'auto_resolve_merge_conflicts' || settingName === 'followup_requires_assignment' || settingName === 'review_status_check_enabled' || settingName === 'plan_dependency_links_readback' || settingName === 'epic_tracking_issue_enabled' || settingName === 'usage_tips_enabled') {
      value = (event.target as HTMLInputElement).checked;
    } else {
      value = event.target.value;
    }
    setSettingDraft(settingName, value);
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-white text-gray-500">
        Loading settings configuration...
      </div>
    );
  }

  const settingsSections: SettingsNavigationSection[] = [
    {
      id: 'model-selection',
      category: 'models',
      searchText: 'model selection AI implementation agent reasoning level effort planning context analysis plan generation summarization fallback pull request PR review prompt guidance review context budget percentage token limit safe input allowance partial reviews scout repository access read-only checkout worktree',
      content: (
        <AIModelSelectionSection
          settings={{
            analysis_model_fast: settings.analysis_model_fast,
            planner_context_model: settings.planner_context_model,
            planner_peer_review_enabled: settings.planner_peer_review_enabled,
            planner_peer_review_models: settings.planner_peer_review_models,
            planner_peer_review_panel_size: settings.planner_peer_review_panel_size,
            planner_peer_review_max_cycles: settings.planner_peer_review_max_cycles,
            planner_generation_model: settings.planner_generation_model,
            default_agent_alias: settings.default_agent_alias,
            model_reasoning_level: settings.model_reasoning_level,
            pr_review_model: settings.pr_review_model,
            pr_review_use_panel: settings.pr_review_use_panel,
            ultrafix_review_panel_size: settings.ultrafix_review_panel_size,
            pr_review_prompt: settings.pr_review_prompt,
            pr_review_context_enabled: settings.pr_review_context_enabled,
            pr_review_context_model: settings.pr_review_context_model,
            pr_review_max_context_tokens: settings.pr_review_max_context_tokens,
            pr_review_context_budget_percent: settings.pr_review_context_budget_percent,
            epic_review_sub_pr_coverage: settings.epic_review_sub_pr_coverage,
            pr_review_repository_access: settings.pr_review_repository_access
          }}
          summarizationSettings={summarizationSettings}
          agents={agents}
          catalogAgents={catalogAgents}
          onSettingChange={handleModelSelectionChange}
          onReviewPromptChange={(event) => setSettingDraft('pr_review_prompt', event.target.value)}
          onReviewPromptBlur={triggerSettingsSave}
          onReviewContextEnabledChange={handleReviewContextEnabledChange}
          onReviewContextBudgetPercentChange={(percent) => setSettingDraft('pr_review_context_budget_percent', percent)}
          onReviewContextBudgetPercentCommit={handleReviewContextBudgetPercentCommit}
          onRemoveLegacyReviewCap={handleRemoveLegacyReviewCap}
          onSummarizationModelChange={handleSummarizationModelChange}
          onSummarizationFallbackModelChange={handleSummarizationFallbackModelChange}
          onDefaultAgentChange={handleDefaultAgentChange}
        />
      )
    },
    {
      id: 'knowledge-base',
      category: 'models',
      searchText: 'knowledge base repository codebase semantic search indexing summaries custom prompt reindex cooldown',
      content: (
        <KnowledgeBaseSection
          settings={summarizationSettings}
          onSettingsChange={handleSummarizationChange}
          onReindexAll={handleReindexAll}
          isReindexing={isReindexing}
        />
      )
    },
    {
      id: 'workflow-processing',
      category: 'workflow',
      searchText: 'workflow processing worker concurrency provider failure replacements retry retries transient 5xx overloaded usage limits 429 spend cap cost budget max cost usd max_cost_usd workflow.yml unattended plan issue limit epic auto-merge preflight plan_unattended_max_issues plan_dependency_links_readback epic_tracking_issue_enabled tracking issue sub-issues parent issue blocked by dependency links read back graph epic external blocker plan spend ceiling plan budget default_max_plan_cost_usd repository defaults update cleanly behind branches update_before_ci require_up_to_date failing active open pull requests resolve merge conflicts follow-up followup comments assignment assignee assigned users propr review status check run commit status required check branch protection',
      content: (
        <WorkflowSettingsSection
          settings={{
            worker_concurrency: settings.worker_concurrency,
            max_provider_replacements: settings.max_provider_replacements,
            clean_branch_update_mode: settings.clean_branch_update_mode,
            auto_resolve_merge_conflicts: settings.auto_resolve_merge_conflicts,
            followup_requires_assignment: settings.followup_requires_assignment,
            review_status_check_enabled: settings.review_status_check_enabled,
            plan_dependency_links_readback: settings.plan_dependency_links_readback,
            epic_tracking_issue_enabled: settings.epic_tracking_issue_enabled,
            default_max_cost_usd: settings.default_max_cost_usd,
            default_max_plan_cost_usd: settings.default_max_plan_cost_usd,
            plan_unattended_max_issues: settings.plan_unattended_max_issues
          }}
          onSettingChange={handleGeneralSettingChange}
          onBlur={triggerSettingsSave}
        />
      )
    },
    {
      id: 'pr-label',
      category: 'workflow',
      searchText: 'pull request PR label follow-up comments monitor GitHub',
      content: (
        <PrLabelSection
          prLabel={prLabel}
          onLabelChange={(event) => setPrLabel(event.target.value)}
          onBlur={() => savePrLabelOnly(prLabel)}
        />
      )
    },
    {
      id: 'primary-processing-labels',
      category: 'workflow',
      searchText: 'primary processing labels issues auto processed state labels GitHub',
      content: (
        <TagListSection
          title="Primary processing labels"
          description="Issues with these labels will be auto-processed."
          items={primaryLabels}
          newItem={newPrimaryLabel}
          onNewItemChange={setNewPrimaryLabel}
          onAddItems={addPrimaryLabels}
          onRemoveItem={removePrimaryLabel}
          placeholder="e.g., AI"
          minItems={1}
          addLabel="Label name"
          emptyMessage="No labels configured."
          helperText="State labels (-processing, -done) are generated automatically."
        />
      )
    },
    {
      id: 'follow-up-keywords',
      category: 'workflow',
      searchText: 'follow-up keywords trigger processing comments phrases',
      content: (
        <TagListSection
          title="Follow-up keywords"
          description="Triggers processing when found in comments."
          items={keywords}
          newItem={newKeyword}
          onNewItemChange={setNewKeyword}
          onAddItems={addKeywords}
          onRemoveItem={removeKeyword}
          placeholder="e.g., PROPR"
          addLabel="Keyword"
          emptyMessage="No keywords configured."
        />
      )
    },
    {
      id: 'follow-up-ignore-keywords',
      category: 'workflow',
      searchText: 'PR pull request follow-up ignore keywords prevent loops comments phrases',
      content: (
        <TagListSection
          title="PR follow-up ignore keywords"
          description="Ignore comments containing these phrases (prevents loops)."
          items={ignoreKeywords}
          newItem={newIgnoreKeyword}
          onNewItemChange={setNewIgnoreKeyword}
          onAddItems={addIgnoreKeywords}
          onRemoveItem={removeIgnoreKeyword}
          placeholder="e.g., Deployment In Progress"
          addLabel="Ignored phrase"
          emptyMessage="No ignore keywords configured."
        />
      )
    },
    {
      id: 'github-user-whitelist',
      category: 'workflow',
      searchText: 'GitHub user whitelist allowed users issue comment processing access trigger actors',
      content: (
        <TagListSection
          title="GitHub trigger whitelist"
          description="Allow these GitHub users to trigger ProPR from issues and comments. This is separate from instance roles, which you manage in Access. An empty whitelist allows every GitHub user."
          items={whitelist}
          newItem={newWhitelistItem}
          onNewItemChange={setNewWhitelistItem}
          onAddItems={addWhitelistItems}
          onRemoveItem={removeWhitelistItem}
          placeholder="e.g., octocat"
          addLabel="GitHub username"
          emptyMessage="Allowed for all users (empty whitelist)."
        />
      )
    },
    {
      id: 'ultrafix',
      category: 'ultrafix',
      searchText: 'ultrafix target review score rating goal maximum max cycles pause seconds stall limit stalled not improving validation validate before fixes not reproduced multi-agent review panel reviewers per cycle synthetic pool exclude author cross-provider automatic escalation chain models fallback order patience reasoning levels',
      content: (
        <UltrafixSettingsSection
          modelAgents={catalogAgents?.length ? catalogAgents : agents}
          onEscalationModelsChange={handleEscalationModelsChange}
          onReviewPanelModelsChange={handleReviewPanelModelsChange}
          settings={settings}
          onSettingChange={handleGeneralSettingChange}
          onBlur={triggerSettingsSave}
        />
      )
    },
    { id: 'agent-network', category: 'sandbox', searchText: 'agent network restricted open egress proxy allowlist firewall hosts outbound internet enforce AGENT_NETWORK_ALLOW built-in default custom list network interface denied hosts',
      content: <AgentNetworkSettingsSection values={settings} defaults={settings.agent_network_defaults} onCommit={handleAgentRunSettingChange} /> },
    {
      id: 'agent-watchdog',
      category: 'sandbox',
      searchText: 'agent watchdog stall timeout inactivity silent hung tool stall degenerate whitespace blank output deltas limit worker slot execution timeout',
      content: (
        <AgentWatchdogSettingsSection
          values={{
            agent_stall_timeout_ms: settings.agent_stall_timeout_ms,
            agent_tool_stall_timeout_ms: settings.agent_tool_stall_timeout_ms,
            agent_degenerate_output_limit: settings.agent_degenerate_output_limit
          }}
          defaults={settings.agent_watchdog_defaults}
          onCommit={handleAgentRunSettingChange}
        />
      )
    },
    ...runnersSections(user),
    ...agentExtensionSections(),
    {
      id: 'agent-tank',
      category: 'integrations',
      searchText: 'LLM usage tracking Agent Tank daemon URL rate limit Claude Antigravity Codex CLI connection mode bundled external disabled',
      content: (
        <AgentTankSection
          settings={agentTankSettings}
          onChange={handleAgentTankChange}
          isAvailable={agentTankAvailable} unavailableReason={agentTankUnavailableReason} isCheckingStatus={agentTankCheckingStatus}
        />
      )
    },
    ...settingsDataSections({ saved: settings, onSaved: (key, value) => setSettings(previous => ({ ...previous, [key]: value })) }),
    {
      id: 'mcp-server',
      category: 'integrations',
      searchText: 'MCP model context protocol AI assistant Claude Claude Code ChatGPT tools connection OAuth enable disable toggle server',
      content: <McpServerSection />
    },
    ...(desktop ? [{
      id: 'desktop-notifications',
      category: 'notifications' as const,
      searchText: 'desktop native notifications operating system task started completed failed needs attention device test alert',
      content: <DesktopNotificationSettingsSection />
    }] : []),
    {
      id: 'personal-notifications',
      category: 'notifications',
      searchText: 'personal notifications browser web push inbox badge quiet hours timezone plans tasks reviews pull requests indexing system failures',
      content: <NotificationSettingsSection />
    },
    ...maintenanceSections(user),
    ...idleShutdownSections(user),
    ...agentRuntimeSections(user),
    {
      id: 'usage-tips',
      category: 'experimental',
      searchText: 'usage tips documentation',
      content: <UsageTipsSettingsSection settings={settings} onChange={handleGeneralSettingChange} onBlur={triggerSettingsSave} />,
    },
    {
      id: 'experimental',
      category: 'experimental',
      searchText: 'experimental features opt-in voice briefings microphone speech spoken listen briefing catch me up device account enable disable desktop browser' +
        (DASHBOARD_AI_ACTIVITY_AVAILABLE ? ' dashboard AI summary summaries activity overview summarization LLM cost' : ''),
      content: <ExperimentalSettingsSection dashboardSummaryEnabled={settings.dashboard_summary_enabled === true} onDashboardSummaryChange={handleDashboardSummaryChange} />
    },
    ...aboutSections(user),
  ];

  return (
    <div className="flex flex-col h-full bg-white">
      <SettingsNavigation
        sections={settingsSections}
        isReadOnly={isDemoMode}
        header={
          <>
            <PageHeading>Settings</PageHeading>
            {isDemoMode && (
              <p className="mt-1 text-sm text-amber-700">Demo mode is read-only. Settings can be inspected but not saved.</p>
            )}
          </>
        }
        {...categoryRoute}
      />

      <SettingsSaveStatusBar saveStatus={saveStatus} globalError={globalError} />
    </div>
  );
};

const SettingsPage: React.FC = () => {
  useDocumentTitle('Settings');
  const user = useCurrentUser();
  const { isDemoMode } = useDemoMode();
  const desktop = useDesktop();

  if (userHasPermission(user, 'instance.manage_settings')) {
    return <AdminSettingsPage />;
  }

  return (
    <div className="flex h-full flex-col bg-white">
      <div className="flex-shrink-0 border-b border-hairline px-4 py-3 sm:py-4">
        <div className="mx-auto max-w-4xl">
          <PageHeading>Settings</PageHeading>
          <p className="mt-1 text-sm text-muted [overflow-wrap:anywhere]">Preferences for {user?.displayName || user?.username || 'your account'}.</p>
        </div>
      </div>
      <fieldset
        disabled={isDemoMode}
        className={`min-w-0 flex-1 overflow-y-auto ${isDemoMode ? 'opacity-70' : ''}`}
      >
        <div className="mx-auto max-w-4xl space-y-10 px-4 py-8">
          <VoiceSettingsSection />
          {desktop && <DesktopNotificationSettingsSection />}
          <NotificationSettingsSection />
        </div>
      </fieldset>
    </div>
  );
};

export default SettingsPage;
