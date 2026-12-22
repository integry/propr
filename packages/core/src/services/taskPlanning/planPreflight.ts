/**
 * Deterministic preflight for an unattended plan start (an epic, or a start with
 * auto-merge). Pure: the caller loads the plan, its issues and the settings; this
 * module only decides. No I/O, no model calls.
 *
 * Errors refuse the start unless the caller acknowledges them; warnings never do.
 */
import { inspectAcceptanceCriteria } from '@propr/shared';

export type PlanPreflightLevel = 'error' | 'warning';

export const PLAN_PREFLIGHT_ERROR_CODES = ['ISSUE_COUNT_EXCEEDED', 'MISSING_ACCEPTANCE_CRITERIA', 'UNMET_DEPENDENCY', 'DEPENDENCY_CYCLE'] as const;
export const PLAN_PREFLIGHT_WARNING_CODES = ['SHORT_ISSUE_BODY', 'GRAPH_WITHOUT_DEPENDENCIES', 'NO_SPEND_CEILING'] as const;
export type PlanPreflightCode = (typeof PLAN_PREFLIGHT_ERROR_CODES)[number] | (typeof PLAN_PREFLIGHT_WARNING_CODES)[number];

export interface PlanPreflightFinding {
  code: PlanPreflightCode;
  level: PlanPreflightLevel;
  /** The selected issue the finding is about; null for plan-wide findings. */
  issueNumber: number | null;
  message: string;
}

export interface PlanPreflightResult {
  /** False when at least one error was found. */
  ok: boolean;
  errors: PlanPreflightFinding[];
  warnings: PlanPreflightFinding[];
}

/** How the start runs its issues; `auto-merge` is a non-epic chain or fan-out with auto-merge. */
export type PlanPreflightMode = 'sequential' | 'parallel' | 'graph' | 'auto-merge';

/** A published plan item: its issue number and the body the issue was published with. */
export interface PlanPreflightItem {
  issueNumber: number;
  body: string | null | undefined;
}

/** A plan issue with its state and recorded prerequisites (plan `dependsOn`). */
export interface PlanPreflightIssue {
  issueNumber: number;
  status: string;
  /** Prerequisite issue numbers (`plan_issues.depends_on_issues`). */
  dependsOn: readonly number[];
  /** Prerequisite plan item ids whose issue was never published. */
  unpublishedDependsOn?: readonly string[];
}

export interface PlanPreflightSettings {
  /** `plan_unattended_max_issues`; 0 disables the issue-count check. */
  maxIssues: number;
  /** The plan's own spend ceiling in USD, if any. */
  planSpendCeilingUsd: number | null;
  /** The instance default plan spend ceiling in USD, if any. */
  instanceSpendCeilingUsd: number | null;
}

export interface PlanPreflightInput {
  items: readonly PlanPreflightItem[];
  /** Selected issue numbers. */
  selected: readonly number[];
  /** Every issue of the plan, selected or not. */
  issues: readonly PlanPreflightIssue[];
  mode: PlanPreflightMode;
  settings: PlanPreflightSettings;
  /**
   * A cycle in the plan's GitHub "blocked by" links, as read back at this start (the issues along it,
   * the first repeated). The stored dependencies were left unchanged.
   */
  dependencyCycle?: readonly number[] | null;
}

/** A selected issue whose body is shorter than this many characters is flagged. */
export const PLAN_PREFLIGHT_MIN_BODY_LENGTH = 200;
/** A graph start of more than this many issues without any dependency is flagged. */
export const PLAN_PREFLIGHT_GRAPH_MIN_ISSUES = 3;

const MERGED = 'merged';

function finding(code: PlanPreflightCode, issueNumber: number | null, message: string): PlanPreflightFinding {
  const level: PlanPreflightLevel = (PLAN_PREFLIGHT_ERROR_CODES as readonly string[]).includes(code) ? 'error' : 'warning';
  return { code, level, issueNumber, message };
}

function countFinding(selected: number, maxIssues: number): PlanPreflightFinding[] {
  if (maxIssues <= 0 || selected <= maxIssues) return [];
  return [finding('ISSUE_COUNT_EXCEEDED', null,
    `${selected} issues are selected, more than the unattended limit of ${maxIssues} (plan_unattended_max_issues). Start fewer issues or acknowledge the preflight.`)];
}

function bodyFindings(issueNumber: number, body: string): PlanPreflightFinding[] {
  const findings: PlanPreflightFinding[] = [];
  // The review reads criteria with this parser, so a body it finds nothing in is literally unreviewable.
  const { criteria, incomplete } = inspectAcceptanceCriteria(body);
  if (!criteria.length) {
    findings.push(finding('MISSING_ACCEPTANCE_CRITERIA', issueNumber, incomplete
      ? `#${issueNumber} exceeded the acceptance criteria parsing budget. Move a concise checklist near the start of the description so review can verify it.`
      : `#${issueNumber} has no acceptance criteria section the review can parse (an "Acceptance criteria" heading followed by a list).`));
  }
  const length = body.trim().length;
  if (length < PLAN_PREFLIGHT_MIN_BODY_LENGTH) {
    findings.push(finding('SHORT_ISSUE_BODY', issueNumber,
      `#${issueNumber} has a ${length}-character body, under ${PLAN_PREFLIGHT_MIN_BODY_LENGTH}; an unattended run may lack the detail it needs.`));
  }
  return findings;
}

function dependencyFindings(issue: PlanPreflightIssue, selected: ReadonlySet<number>, merged: ReadonlySet<number>): PlanPreflightFinding[] {
  const missing = issue.dependsOn.filter(number => !selected.has(number) && !merged.has(number)).map(number => `#${number}`);
  const unpublished = (issue.unpublishedDependsOn ?? []).map(id => `"${id}" (never published)`);
  const unmet = [...missing, ...unpublished];
  if (!unmet.length) return [];
  return [finding('UNMET_DEPENDENCY', issue.issueNumber,
    `#${issue.issueNumber} depends on ${unmet.join(', ')}, which is neither selected nor merged.`)];
}

function graphFinding(input: PlanPreflightInput, selectedIssues: readonly PlanPreflightIssue[]): PlanPreflightFinding[] {
  if (input.mode !== 'graph' || input.selected.length <= PLAN_PREFLIGHT_GRAPH_MIN_ISSUES) return [];
  const anyDependency = selectedIssues.some(issue => issue.dependsOn.length > 0 || (issue.unpublishedDependsOn ?? []).length > 0);
  if (anyDependency) return [];
  return [finding('GRAPH_WITHOUT_DEPENDENCIES', null,
    `Graph mode with ${input.selected.length} issues and no dependencies starts them all at once (within maxParallel); a sequential epic may be what you want.`)];
}

function cycleFinding(cycle: readonly number[] | null | undefined): PlanPreflightFinding[] {
  if (!cycle?.length) return [];
  return [finding('DEPENDENCY_CYCLE', cycle[0],
    `The GitHub "blocked by" links of ${[...new Set(cycle)].map(issue => `#${issue}`).join(', ')} form a cycle (${cycle.map(issue => `#${issue}`).join(' -> ')}); `
    + 'the stored dependencies were kept. Remove one of these links on GitHub and start again.')];
}

function spendFinding(settings: PlanPreflightSettings): PlanPreflightFinding[] {
  const set = (value: number | null) => typeof value === 'number' && Number.isFinite(value) && value > 0;
  if (set(settings.planSpendCeilingUsd) || set(settings.instanceSpendCeilingUsd)) return [];
  return [finding('NO_SPEND_CEILING', null, 'No spend ceiling is set on the plan and no instance default applies; nothing bounds what this run may spend.')];
}

/** Every finding for one start, errors first, each group in selection order. */
export function runPlanPreflight(input: PlanPreflightInput): PlanPreflightResult {
  const selected = new Set(input.selected);
  const issueByNumber = new Map(input.issues.map(issue => [issue.issueNumber, issue]));
  const bodyByNumber = new Map(input.items.map(item => [item.issueNumber, item.body ?? '']));
  const merged = new Set(input.issues.filter(issue => issue.status === MERGED).map(issue => issue.issueNumber));
  const selectedIssues = input.selected.map(number => issueByNumber.get(number) ?? { issueNumber: number, status: 'pending', dependsOn: [] });
  const findings = [
    ...countFinding(input.selected.length, input.settings.maxIssues),
    ...input.selected.flatMap(number => bodyFindings(number, bodyByNumber.get(number) ?? '')),
    ...selectedIssues.flatMap(issue => dependencyFindings(issue, selected, merged)),
    ...cycleFinding(input.dependencyCycle),
    ...graphFinding(input, selectedIssues),
    ...spendFinding(input.settings),
  ];
  const errors = findings.filter(entry => entry.level === 'error');
  const warnings = findings.filter(entry => entry.level === 'warning');
  return { ok: errors.length === 0, errors, warnings };
}

/** Whether a start runs unattended (epic or auto-merge) and so needs a preflight. */
export function planStartNeedsPreflight(start: { useEpic: boolean; autoMerge: boolean }): boolean {
  return start.useEpic || start.autoMerge;
}

/** The preflight mode of a start. */
export function planPreflightMode(start: { useEpic: boolean; epicExecution?: string | null }): PlanPreflightMode {
  if (!start.useEpic) return 'auto-merge';
  if (start.epicExecution === 'graph' || start.epicExecution === 'parallel') return start.epicExecution;
  return 'sequential';
}
