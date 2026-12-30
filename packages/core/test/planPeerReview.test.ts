import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '../src/db/connection.js';
import { reviewPlanPanel } from '../src/services/taskPlanningService.js';

after(closeConnection);

const input = {
  draftId: 'peer-review-test', repository: 'acme/repo', worktreePath: '', githubToken: '',
  generationModel: 'author:model', brief: 'Document the change', context: 'docs/',
  plan: [{ id: 'docs', title: 'Docs', body: 'Write docs', implementation: 'Edit docs' }],
  settings: { planner_peer_review_max_cycles: 2 },
};

test('distinct reviewers start concurrently, attribute spend to the draft and bound refinement cycles', async () => {
  const calls: string[] = [];
  let refining = 0;
  const result = await reviewPlanPanel(input, {
    loadCandidates: async () => ['author:model', 'other:model', 'one:first', 'another:first', 'one:first', 'two:second'],
    analyze: async call => {
      calls.push(call.model);
      await Promise.resolve();
      assert.equal(calls.length % 2, 0);
      assert.equal(call.taskId, input.draftId);
      assert.equal(call.executionType, 'plan-generation');
      if (call.model === 'two:second') throw new Error('unavailable');
      return JSON.stringify({ score: 48, verdict: 'revise', findings: [
        { severity: 'major', target: 'docs', flaw: 'Missing install instructions', fix: 'Add setup steps' },
      ] });
    },
    refine: async options => {
      refining++;
      assert.equal(options.draftId, input.draftId);
      assert.match(options.instruction, /Add setup steps/);
      return { plan: [{ ...options.currentPlan[0], title: 'Revised ' + refining }], action: 'modified', summary: 'Added setup steps', model: input.generationModel };
    },
  });
  assert.deepEqual(calls, ['one:first', 'two:second', 'one:first', 'two:second']);
  assert.equal(refining, 2);
  assert.equal(result.plan[0].title, 'Revised 2');
  assert.equal(result.cycles.length, 2);
  assert.match(JSON.stringify(result.cycles), /unavailable/);
});

test('unavailable or author-only panels preserve the valid plan', async () => {
  for (const candidates of [[], [input.generationModel], ['one:first']]) {
    let calls = 0;
    const result = await reviewPlanPanel(input, {
      loadCandidates: async () => candidates,
      analyze: async () => { calls++; return 'malformed'; },
      refine: async () => assert.fail('no actionable findings'),
    });
    assert.equal(calls, candidates.includes('one:first') ? 1 : 0);
    assert.equal(result.plan, input.plan);
    assert.equal(result.cycles.length, 1);
  }
});

test('intake preserves a panelist’s blocking question and requires approval after refinement', async () => {
  const automatic = { ...input, checkIntakeReadiness: true };
  const blocked = await reviewPlanPanel(automatic, {
    loadCandidates: async () => ['one:first'],
    analyze: async () => JSON.stringify({ score: 30, verdict: 'NEEDS_INPUT', findings: [
      { severity: 'blocker', target: 'docs', flaw: 'Audience unknown', fix: 'Who is the intended audience?' },
    ] }),
    refine: async () => assert.fail('Only the author can decide the audience'),
  });
  assert.equal(blocked.plan[0].implementation, 'NEEDS_INPUT\nWho is the intended audience?');
  let reviews = 0;
  const approved = await reviewPlanPanel({ ...automatic, overrides: { maxCycles: 1 } }, {
    loadCandidates: async () => ['one:first'],
    analyze: async () => JSON.stringify(++reviews === 1
      ? { score: 50, verdict: 'REVISE', findings: [{ severity: 'major', target: 'docs', flaw: 'Missing setup', fix: 'Add setup' }] }
      : { score: 95, verdict: 'APPROVE', findings: [] }),
    refine: async () => ({ plan: [{ ...input.plan[0], title: 'Setup guide', implementation: 'READY\nAdd setup steps' }], action: 'modified', summary: 'Added setup', model: input.generationModel }),
  });
  assert.equal(reviews, 2);
  assert.equal(approved.plan[0].title, 'Setup guide');
  assert.equal(approved.plan[0].implementation, 'Add setup steps');
});

test('intake rejects a refinement that splits the task before asking the panel to approve it', async () => {
  await assert.rejects(reviewPlanPanel({ ...input, checkIntakeReadiness: true }, {
    loadCandidates: async () => ['one:first'],
    analyze: async () => JSON.stringify({ score: 50, verdict: 'REVISE', findings: [
      { severity: 'major', target: 'docs', flaw: 'Missing setup', fix: 'Document setup' },
    ] }),
    refine: async () => ({
      plan: [...input.plan, { ...input.plan[0], id: 'setup' }], action: 'modified', summary: 'Added setup', model: input.generationModel,
    }),
  }), /exactly one task/);
});
