import React from 'react';
import { Check, CheckCircle, Info, Layers, ListChecks, Loader2, ArrowDownToLine } from 'lucide-react';
import { AgentModelPair } from '../../api/planIssuesApi';
import { PlanTask, type UltrafixValidationSetting } from '../../api/plannerApi';
import type { InstanceCatalogAgent } from '@propr/shared';
import AgentModelSelector from './AgentModelSelector';
import { UltrafixSettingsControls } from './PlanIssueRowComponents';
import { useUltrafixDefaults } from './useUltrafixDefaults';
import { ExecutionConfigPopover } from './ExecutionConfigPopover';
import { getExecutionConfigSummary } from './planIssueRowUtils';
import { getOutlineTitle } from './planDisplayName';
import { EpicOnCompleteControl } from './EpicOnCompleteControl';
import type { EpicOnComplete } from '../../api/plannerTypes';

type CreatedIssueRef = { number: number; url?: string; title?: string };
type ReceivedIssueRef = CreatedIssueRef & { taskIndex: number };

/**
 * The issue a task became: the persisted link, else the received event that names this task.
 * Issues created before this client connected stay unresolved rather than borrowing a neighbour's link.
 */
const findCreatedIssue = (task: PlanTask, index: number, createdIssues: ReceivedIssueRef[]): CreatedIssueRef | null => {
  if (task.issue_number) return { number: task.issue_number, url: task.issue_url };
  return createdIssues.find(issue => issue.taskIndex === index) ?? null;
};

/** Issue creation renders inside the same execution matrix the created issues will occupy. */
export const TasksBeingCreated: React.FC<{
  tasks: PlanTask[];
  issueCreationProgress: { createdCount: number; failedCount?: number; lastCreatedIssue?: CreatedIssueRef | null; createdIssues?: ReceivedIssueRef[] };
  spinnerRotationDegrees?: number;
}> = ({ tasks, issueCreationProgress, spinnerRotationDegrees }) => {
  const { createdCount, failedCount = 0, lastCreatedIssue } = issueCreationProgress;
  const createdIssues = issueCreationProgress.createdIssues
    ?? (lastCreatedIssue && createdCount > 0 ? [{ ...lastCreatedIssue, taskIndex: createdCount + failedCount - 1 }] : []);
  return (
    <div className="divide-y divide-slate-100 rounded-md border border-slate-200 bg-white">
      {tasks.map((task, index) => {
        const created = findCreatedIssue(task, index, createdIssues);
        const isCreated = created !== null || index < createdCount;
        const isCreating = !isCreated && index === createdCount;

        return (
          <div key={task.id || index} className="flex items-center gap-3 px-3 sm:px-4 py-2" data-testid="issue-creation-row">
            {created ? (
              <a
                href={created.url || undefined}
                target="_blank"
                rel="noopener noreferrer"
                className="w-14 sm:w-16 flex-shrink-0 font-mono text-xs text-slate-600 hover:text-primary-600"
              >
                #{created.number}
              </a>
            ) : (
              <span className="w-14 sm:w-16 flex-shrink-0 font-mono text-xs text-slate-400">{isCreated ? '#…' : '—'}</span>
            )}
            <span className="w-20 sm:w-24 flex-shrink-0">
              <span className={`inline-flex items-center gap-1.5 px-1.5 py-0.5 text-xs font-medium rounded border ${
                isCreated ? 'text-slate-500 bg-slate-50 border-slate-200'
                  : isCreating ? 'text-teal-700 bg-teal-50 border-teal-200'
                  : 'text-slate-600 bg-white border-slate-200'
              }`}>
                {isCreated ? (
                  <Check size={10} strokeWidth={3} />
                ) : isCreating ? (
                  <Loader2
                    size={10}
                    className={spinnerRotationDegrees === undefined ? 'animate-spin' : ''}
                    style={spinnerRotationDegrees === undefined ? undefined : { transform: `rotate(${spinnerRotationDegrees}deg)` }}
                  />
                ) : null}
                {isCreated ? 'Created' : isCreating ? 'Creating' : 'Queued'}
              </span>
            </span>
            {/* The plan name and counter ("Agents v1 (6/17):") repeat on every row, so rows lead with the step itself. */}
            <span className={`flex-1 min-w-0 text-sm truncate ${isCreated ? 'text-slate-500' : 'text-slate-800'}`} title={task.title}>
              {index + 1}. {getOutlineTitle(task.title)}
            </span>
          </div>
        );
      })}
    </div>
  );
};

interface ExecutionOptionsToolbarProps {
  agents: InstanceCatalogAgent[];
  globalAgent: string | null; globalModel: string | null; globalIsMulti: boolean;
  globalSelectedModels: AgentModelPair[]; applyingGlobal: boolean;
  handleGlobalAgentChange: (agent: string | null) => void;
  handleGlobalModelChange: (model: string | null) => void;
  handleGlobalMultiToggle: (isMulti: boolean) => void;
  handleGlobalMultiModelChange: (models: AgentModelPair[]) => void;
  handleApplyToAll: () => void;
  autoMerge?: boolean; onAutoMergeChange?: (value: boolean) => void;
  useEpic?: boolean; onUseEpicChange?: (value: boolean) => void;
  /** The epic finalization policy; its control shows only for an epic plan. */
  epicOnComplete?: EpicOnComplete; onEpicOnCompleteChange?: (value: EpicOnComplete) => void;
  runUltrafix?: boolean; onRunUltrafixChange?: (value: boolean) => void;
  ultrafixGoal?: number | null; onUltrafixGoalChange?: (value: number | null) => void;
  ultrafixMaxCycles?: number | null; onUltrafixMaxCyclesChange?: (value: number | null) => void;
  ultrafixValidation?: UltrafixValidationSetting | null; onUltrafixValidationChange?: (value: UltrafixValidationSetting | null) => void;
  tasks: PlanTask[];
  disableImplementation?: boolean;
}

const GlobalAgentControls: React.FC<Pick<ExecutionOptionsToolbarProps,
  'agents' |
  'globalAgent' |
  'globalModel' |
  'globalIsMulti' |
  'globalSelectedModels' |
  'applyingGlobal' |
  'handleGlobalAgentChange' |
  'handleGlobalModelChange' |
  'handleGlobalMultiToggle' |
  'handleGlobalMultiModelChange' |
  'handleApplyToAll' |
  'disableImplementation'
>> = ({
  agents, globalAgent, globalModel, globalIsMulti, globalSelectedModels,
  applyingGlobal, handleGlobalAgentChange, handleGlobalModelChange,
  handleGlobalMultiToggle, handleGlobalMultiModelChange, handleApplyToAll,
  disableImplementation = false,
}) => (
  <div className="flex flex-col gap-2">
    <span className="text-[11px] font-bold uppercase tracking-widest text-slate-500 flex-shrink-0">Default Agent</span>
    <div className="flex flex-wrap items-center gap-2">
      <AgentModelSelector
        agents={agents} selectedAgent={globalAgent} selectedModel={globalModel}
        onAgentChange={handleGlobalAgentChange} onModelChange={handleGlobalModelChange}
        disabled={applyingGlobal || disableImplementation} compact isMulti={globalIsMulti}
        onMultiToggle={handleGlobalMultiToggle} selectedModels={globalSelectedModels}
        onMultiModelChange={handleGlobalMultiModelChange}
        onMultiConfirm={handleApplyToAll} autoOpenMultiDropdown
      />
      {!globalIsMulti && (
        <button
          onClick={handleApplyToAll}
          disabled={!globalAgent || applyingGlobal || disableImplementation}
          className="inline-flex items-center gap-1.5 px-2 sm:px-3 py-1.5 text-xs sm:text-sm font-medium rounded-md border border-slate-300 bg-white text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
        >
          {applyingGlobal ? (
            <><Loader2 size={14} className="animate-spin" /><span className="hidden sm:inline">Applying...</span></>
          ) : (
            <><CheckCircle size={14} /><span className="hidden sm:inline">Apply to All</span><span className="sm:hidden">Apply</span></>
          )}
        </button>
      )}
    </div>
  </div>
);

interface ExecutionModeToggleProps {
  useEpic: boolean;
  disabled: boolean;
  onChange?: (value: boolean) => void;
}

const ExecutionModeToggle: React.FC<ExecutionModeToggleProps> = ({ useEpic, disabled, onChange }) => {
  const options = [
    { value: true, label: 'Execute as Epic PR', shortLabel: 'Epic PR', icon: Layers, title: 'Runs every remaining issue in order and collects their PRs into one overarching Epic PR' },
    { value: false, label: 'Execute as Individual Tasks', shortLabel: 'Individual', icon: ListChecks, title: 'Each issue opens its own PR against the base branch' },
  ];
  // Phones get short labels without icons so the toggle and the config button share one row.
  return (
    <div role="radiogroup" aria-label="Execution mode" className="inline-flex flex-shrink-0 rounded-md border border-slate-300 bg-white p-0.5" data-testid="execution-mode-toggle">
      {options.map(({ value, label, shortLabel, icon: Icon, title }) => {
        const selected = useEpic === value;
        return (
          <button
            key={label}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={label}
            disabled={disabled}
            title={title}
            onClick={() => { if (!selected) onChange?.(value); }}
            className={`touch-hit inline-flex items-center gap-1.5 whitespace-nowrap rounded px-2 sm:px-2.5 py-1 text-xs sm:text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
              selected ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <Icon size={14} className="hidden sm:block" />
            <span className="sm:hidden">{shortLabel}</span>
            <span className="hidden sm:inline">{label}</span>
          </button>
        );
      })}
    </div>
  );
};

/** The plan's Ultrafix validation mode; the empty choice leaves the instance setting in effect. */
const UltrafixValidationSelect: React.FC<{
  value: UltrafixValidationSetting | null;
  disabled: boolean;
  onChange: (value: UltrafixValidationSetting | null) => void;
}> = ({ value, disabled, onChange }) => (
  <label className="flex items-center gap-1.5 pl-6 text-xs text-slate-700" data-testid="ultrafix-validation-setting"
    title="Run a finding validation before a fix; findings it cannot reproduce, or that fall outside the issue's or plan's scope, are declined, not fixed">
    <span aria-hidden="true" className="text-slate-400">↳</span>
    <span>Validate before fixes</span>
    <select
      value={value ?? ''}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value === '' ? null : e.target.value as UltrafixValidationSetting)}
      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
      aria-label="Ultrafix validation before fixes"
    >
      <option value="">Instance setting</option>
      <option value="on_stall">On stall</option>
      <option value="static">Static (unexecuted findings)</option>
      <option value="off">Off</option>
    </select>
  </label>
);

export const ExecutionOptionsToolbar: React.FC<ExecutionOptionsToolbarProps> = ({
  agents, globalAgent, globalModel, globalIsMulti, globalSelectedModels,
  applyingGlobal, handleGlobalAgentChange, handleGlobalModelChange,
  handleGlobalMultiToggle, handleGlobalMultiModelChange, handleApplyToAll,
  autoMerge, onAutoMergeChange, useEpic, onUseEpicChange, epicOnComplete = 'none', onEpicOnCompleteChange,
  runUltrafix, onRunUltrafixChange, ultrafixGoal, onUltrafixGoalChange, ultrafixMaxCycles, onUltrafixMaxCyclesChange,
  ultrafixValidation, onUltrafixValidationChange,
  tasks, disableImplementation = false,
}) => {
  const ultrafixEnabled = runUltrafix || false;
  const ultrafixDefaults = useUltrafixDefaults(ultrafixEnabled);
  const isBatchPlan = tasks.length >= 2;
  const summary = getExecutionConfigSummary({
    showAgent: isBatchPlan, globalAgent, globalModel, globalIsMulti, globalSelectedModels, autoMerge, runUltrafix, ultrafixGoal: ultrafixGoal ?? ultrafixDefaults?.ratingGoal,
  });

  // One bar: the execution mode on the left, every other setting behind the config summary on the right.
  // Phones keep both on a single row; the config summary truncates instead of wrapping.
  return (
    <div className="flex flex-nowrap sm:flex-wrap items-center justify-between gap-2 py-2 border-b border-slate-200 bg-slate-50 px-3 sm:px-4 -mx-4 mb-3" data-testid="execution-options-bar">
      {isBatchPlan ? (
        <ExecutionModeToggle useEpic={useEpic || false} disabled={disableImplementation} onChange={onUseEpicChange} />
      ) : <span />}
      <ExecutionConfigPopover summary={summary}>
        <div className="flex flex-col gap-4">
          {isBatchPlan && (
            <GlobalAgentControls
              agents={agents}
              globalAgent={globalAgent}
              globalModel={globalModel}
              globalIsMulti={globalIsMulti}
              globalSelectedModels={globalSelectedModels}
              applyingGlobal={applyingGlobal}
              handleGlobalAgentChange={handleGlobalAgentChange}
              handleGlobalModelChange={handleGlobalModelChange}
              handleGlobalMultiToggle={handleGlobalMultiToggle}
              handleGlobalMultiModelChange={handleGlobalMultiModelChange}
              handleApplyToAll={handleApplyToAll}
              disableImplementation={disableImplementation}
            />
          )}
          <div className="flex flex-col gap-2">
            <span className="text-[11px] font-bold uppercase tracking-widest text-slate-500">PR Options</span>
            {/* One option per line; ultrafix parameters nest under the checkbox they depend on */}
            <label className="flex items-center gap-2 text-xs sm:text-sm text-slate-700 cursor-pointer select-none" title="Automatically merges the PR when all CI checks pass">
              <input type="checkbox" checked={autoMerge || false} onChange={(e) => onAutoMergeChange?.(e.target.checked)} disabled={disableImplementation} className="w-4 h-4 text-primary-600 border-slate-300 rounded focus:ring-primary-500 cursor-pointer disabled:cursor-not-allowed" />
              <ArrowDownToLine size={14} className="text-slate-500 hidden sm:block" />
              <span>Auto-merge if checks pass</span>
              <Info size={14} className="text-slate-400 hover:text-slate-600 transition-colors" />
            </label>
            {isBatchPlan && useEpic && (
              <EpicOnCompleteControl value={epicOnComplete} onChange={onEpicOnCompleteChange} disabled={disableImplementation} />
            )}
            <div className="flex flex-col gap-1.5">
              <label className="flex items-center gap-2 text-xs sm:text-sm text-slate-700 cursor-pointer select-none" title="Automatically run ultrafix after the PR is opened">
                <input type="checkbox" checked={runUltrafix || false} onChange={(e) => onRunUltrafixChange?.(e.target.checked)} disabled={disableImplementation} className="w-4 h-4 text-primary-600 border-slate-300 rounded focus:ring-primary-500 cursor-pointer disabled:cursor-not-allowed" />
                <span>Run ultrafix after PR</span>
              </label>
              {ultrafixEnabled && (
                <div className="flex items-start gap-1.5 pl-6" data-testid="ultrafix-nested-settings">
                  <span aria-hidden="true" className="pt-1 text-xs text-slate-400">↳</span>
                  <UltrafixSettingsControls
                    enabled={!disableImplementation}
                    goal={ultrafixGoal}
                    maxCycles={ultrafixMaxCycles}
                    onGoalChange={(value) => onUltrafixGoalChange?.(value)}
                    onMaxCyclesChange={(value) => onUltrafixMaxCyclesChange?.(value)}
                    defaultGoal={ultrafixDefaults?.ratingGoal}
                    defaultMaxCycles={ultrafixDefaults?.maxCycles}
                    goalPlaceholder="Instance setting"
                    maxPlaceholder="—"
                    inputClassName="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-mono disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
                    goalInputWidthClassName="w-44"
                    maxInputWidthClassName="w-16"
                    containerClassName="flex flex-col gap-1"
                    errorClassName="text-[11px] text-amber-700"
                  />
                </div>
              )}
              {ultrafixEnabled && (
                <UltrafixValidationSelect
                  value={ultrafixValidation ?? null}
                  disabled={disableImplementation}
                  onChange={(value) => onUltrafixValidationChange?.(value)}
                />
              )}
            </div>
          </div>
        </div>
      </ExecutionConfigPopover>
    </div>
  );
};
