import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  planPreflightMode, planStartNeedsPreflight, runPlanPreflight,
  type PlanPreflightInput, type PlanPreflightIssue,
} from '../src/services/taskPlanning/planPreflight.js';

/** The pure plan start preflight: one test per row of the check table, plus the gates around it. */

const GOOD_BODY = `${'Context for the change. '.repeat(10)}

## Acceptance criteria

- [ ] The change works.
- [ ] It is tested.
`;

function issue(issueNumber: number, dependsOn: number[] = [], status = 'pending'): PlanPreflightIssue {
  return { issueNumber, status, dependsOn };
}

function input(overrides: Partial<PlanPreflightInput> = {}): PlanPreflightInput {
  const issues = overrides.issues ?? [issue(1), issue(2)];
  return {
    items: issues.map(entry => ({ issueNumber: entry.issueNumber, body: GOOD_BODY })),
    selected: issues.map(entry => entry.issueNumber),
    issues,
    mode: 'sequential',
    settings: { maxIssues: 25, planSpendCeilingUsd: 50, instanceSpendCeilingUsd: null },
    ...overrides,
  };
}

const codes = (findings: Array<{ code: string }>) => findings.map(entry => entry.code);

test('a well-formed selection has no findings', () => {
  assert.deepEqual(runPlanPreflight(input()), { ok: true, errors: [], warnings: [] });
});

test('more issues than plan_unattended_max_issues is an error', () => {
  const issues = Array.from({ length: 30 }, (_, index) => issue(index + 1));
  const result = runPlanPreflight(input({ issues }));
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result.errors), ['ISSUE_COUNT_EXCEEDED']);
  assert.equal(result.errors[0].issueNumber, null);
  assert.match(result.errors[0].message, /30 issues .* limit of 25/);
});

test('a limit of 0 disables the count check only', () => {
  const issues = Array.from({ length: 30 }, (_, index) => issue(index + 1));
  const items = issues.map(entry => ({ issueNumber: entry.issueNumber, body: entry.issueNumber === 7 ? 'short' : GOOD_BODY }));
  const result = runPlanPreflight(input({ issues, items, settings: { maxIssues: 0, planSpendCeilingUsd: null, instanceSpendCeilingUsd: null } }));
  assert.deepEqual(codes(result.errors), ['MISSING_ACCEPTANCE_CRITERIA']);
  assert.deepEqual(codes(result.warnings), ['SHORT_ISSUE_BODY', 'NO_SPEND_CEILING']);
});

test('an issue at the limit passes the count check', () => {
  const issues = Array.from({ length: 25 }, (_, index) => issue(index + 1));
  assert.equal(runPlanPreflight(input({ issues })).ok, true);
});

test('an issue without an acceptance criteria section the review can parse is an error naming it', () => {
  const body = `${'Detailed description without criteria. '.repeat(10)}\n\n## Notes\n\n- something`;
  const result = runPlanPreflight(input({ items: [{ issueNumber: 1, body: GOOD_BODY }, { issueNumber: 2, body }] }));
  assert.deepEqual(result.errors.map(entry => [entry.code, entry.issueNumber]), [['MISSING_ACCEPTANCE_CRITERIA', 2]]);
  assert.match(result.errors[0].message, /#2/);
  assert.deepEqual(result.warnings, []);
});

test('a heading with an empty list counts as no criteria; an item without a body counts as no criteria', () => {
  const result = runPlanPreflight(input({ items: [{ issueNumber: 1, body: '## Acceptance criteria\n\n- [ ]\n' }] }));
  assert.deepEqual(result.errors.map(entry => entry.issueNumber), [1, 2]);
});

test('a dependency neither selected nor merged is an error; a merged or selected one is not', () => {
  const issues = [issue(1), issue(2, [1]), issue(3, [4]), issue(4), issue(5, [6]), issue(6, [], 'merged')];
  const selected = [1, 2, 3, 5];
  const items = selected.map(number => ({ issueNumber: number, body: GOOD_BODY }));
  const result = runPlanPreflight(input({ issues, selected, items }));
  assert.deepEqual(result.errors.map(entry => [entry.code, entry.issueNumber]), [['UNMET_DEPENDENCY', 3]]);
  assert.match(result.errors[0].message, /#3 depends on #4/);
});

test('a prerequisite that was never published is an unmet dependency', () => {
  const issues = [issue(1), { ...issue(2), unpublishedDependsOn: ['setup'] }];
  const result = runPlanPreflight(input({ issues }));
  assert.deepEqual(codes(result.errors), ['UNMET_DEPENDENCY']);
  assert.match(result.errors[0].message, /"setup" \(never published\)/);
});

test('a body under 200 characters is a warning, not an error', () => {
  const short = '## Acceptance criteria\n\n- It works.\n';
  const result = runPlanPreflight(input({ items: [{ issueNumber: 1, body: short }, { issueNumber: 2, body: GOOD_BODY }] }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings.map(entry => [entry.code, entry.issueNumber]), [['SHORT_ISSUE_BODY', 1]]);
});

test('graph mode with more than three issues and no dependencies is a warning', () => {
  const issues = [issue(1), issue(2), issue(3), issue(4)];
  assert.deepEqual(codes(runPlanPreflight(input({ issues, mode: 'graph' })).warnings), ['GRAPH_WITHOUT_DEPENDENCIES']);
  assert.deepEqual(runPlanPreflight(input({ issues, mode: 'sequential' })).warnings, []);
  assert.deepEqual(runPlanPreflight(input({ issues: issues.slice(0, 3), mode: 'graph' })).warnings, []);
  assert.deepEqual(runPlanPreflight(input({ issues: [issue(1), issue(2, [1]), issue(3), issue(4)], mode: 'graph' })).warnings, []);
});

test('no plan spend ceiling and no instance default is a warning; either one clears it', () => {
  const none = { maxIssues: 25, planSpendCeilingUsd: null, instanceSpendCeilingUsd: null };
  assert.deepEqual(codes(runPlanPreflight(input({ settings: none })).warnings), ['NO_SPEND_CEILING']);
  assert.deepEqual(codes(runPlanPreflight(input({ settings: { ...none, planSpendCeilingUsd: 0 } })).warnings), ['NO_SPEND_CEILING']);
  assert.deepEqual(runPlanPreflight(input({ settings: { ...none, instanceSpendCeilingUsd: 100 } })).warnings, []);
  assert.deepEqual(runPlanPreflight(input({ settings: { ...none, planSpendCeilingUsd: 10 } })).warnings, []);
});

test('warnings alone leave the result ok', () => {
  const result = runPlanPreflight(input({ settings: { maxIssues: 25, planSpendCeilingUsd: null, instanceSpendCeilingUsd: null },
    items: [{ issueNumber: 1, body: '## Acceptance criteria\n\n- ok\n' }, { issueNumber: 2, body: GOOD_BODY }] }));
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(codes(result.warnings), ['SHORT_ISSUE_BODY', 'NO_SPEND_CEILING']);
  assert.ok(result.warnings.every(entry => entry.level === 'warning'));
});

test('every error is reported at once', () => {
  const issues = [...Array.from({ length: 26 }, (_, index) => issue(index + 1)), issue(27, [99])];
  const items = issues.map(entry => ({ issueNumber: entry.issueNumber, body: entry.issueNumber === 3 ? 'no criteria' : GOOD_BODY }));
  const result = runPlanPreflight(input({ issues, items }));
  assert.deepEqual(codes(result.errors), ['ISSUE_COUNT_EXCEEDED', 'MISSING_ACCEPTANCE_CRITERIA', 'UNMET_DEPENDENCY']);
  assert.ok(result.errors.every(entry => entry.level === 'error'));
});

test('only epic or auto-merge starts need a preflight', () => {
  assert.equal(planStartNeedsPreflight({ useEpic: false, autoMerge: false }), false);
  assert.equal(planStartNeedsPreflight({ useEpic: true, autoMerge: false }), true);
  assert.equal(planStartNeedsPreflight({ useEpic: false, autoMerge: true }), true);
  assert.equal(planPreflightMode({ useEpic: false }), 'auto-merge');
  assert.equal(planPreflightMode({ useEpic: true }), 'sequential');
  assert.equal(planPreflightMode({ useEpic: true, epicExecution: 'graph' }), 'graph');
});


test('an incomplete acceptance checklist blocks preflight with a size-specific explanation', () => {
  const notes = Array.from({ length: 205 }, (_, index) => `Handover note ${index + 1}.`);
  const body = ['## Acceptance criteria', '- Confirm the final report.', ...notes].join('\n\n');
  const result = runPlanPreflight(input({ items: [{ issueNumber: 1, body }, { issueNumber: 2, body: GOOD_BODY }] }));
  assert.deepEqual(codes(result.errors), ['MISSING_ACCEPTANCE_CRITERIA']);
  assert.match(result.errors[0].message, /exceeded the acceptance criteria parsing budget/);
});
