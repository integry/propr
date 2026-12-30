import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '../src/db/connection.js';
import { reviewPlanPanel } from '../src/services/taskPlanningService.js';

after(closeConnection);

const input = {
  draftId: 'peer-review-test', repository: 'acme/repo', worktreePath: '', githubToken: '',
  generationModel: 'author:model', authorModels: ['author:model'], brief: 'Document the change', context: 'docs/',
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
      call.onPhysicalModels?.([call.model]);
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
      return { plan: [{ ...options.currentPlan[0], title: 'Revised ' + refining }], action: 'modified', summary: 'Added setup steps', model: input.generationModel, authorModels: input.authorModels };
    },
  });
  assert.deepEqual(calls, ['one:first', 'two:second', 'one:first', 'two:second']);
  assert.equal(refining, 2);
  assert.equal(result.plan[0].title, 'Revised 2');
  assert.equal(result.cycles.length, 2);
  assert.match(JSON.stringify(result.cycles), /error/);
});

test('unavailable or author-only panels preserve the valid plan', async () => {
  for (const candidates of [[], [input.generationModel], ['one:first']]) {
    let calls = 0;
    const result = await reviewPlanPanel(input, {
      loadCandidates: async () => candidates,
      analyze: async call => { calls++; call.onPhysicalModels?.([call.model]); return 'malformed'; },
      refine: async () => assert.fail('no actionable findings'),
    });
    assert.equal(calls, candidates.includes('one:first') ? 1 : 0);
    assert.equal(result.plan, input.plan);
    assert.equal(result.cycles.length, 1);
  }
});

test('the actual fallback and repair authors are excluded, then the new refiner is excluded too', async () => {
  const calls: string[] = [];
  let round = 0;
  const result = await reviewPlanPanel({
    ...input, generationModel: 'virtual:preferred', authorModels: ['fallback:real-author', 'repair:repair-model'],
    overrides: { panelSize: 1, maxCycles: 2 },
  }, {
    loadCandidates: async () => ['other:real-author', 'repair:repair-model', 'peer:first', 'peer:second'],
    analyze: async options => {
      calls.push(options.model);
      options.onPhysicalModels?.([options.model]);
      return JSON.stringify({ score: 50, verdict: 'revise', findings: [
        { severity: 'major', target: 'docs', flaw: 'Missing test', fix: 'Add test' },
      ] });
    },
    refine: async options => ({
      plan: [{ ...options.currentPlan[0], title: 'Revised ' + ++round }], action: 'modified',
      summary: 'Test', model: 'peer:first', authorModels: ['peer:first'],
    }),
  });
  assert.deepEqual(calls, ['peer:first', 'peer:second']);
  assert.deepEqual(result.authorModels, ['fallback:real-author', 'repair:repair-model', 'peer:first']);
});

test('missing physical author evidence is not replaced by a configured route', async () => {
  const result = await reviewPlanPanel({ ...input, authorModels: undefined }, {
    loadCandidates: async () => assert.fail('unknown author must not start a panel'),
    analyze: async () => assert.fail('unexpected spend'),
    refine: async () => assert.fail('unexpected spend'),
  });
  assert.equal(result.plan, input.plan);
  assert.match(JSON.stringify(result.cycles), /authorship unavailable/);
});

test('withdrawal between review and refinement prevents further model work', async () => {
  let active = true;
  const result = await reviewPlanPanel({ ...input, assertCurrent: async () => {
    if (!active) throw new Error('cancelled');
  } }, {
    loadCandidates: async () => ['one:first'],
    analyze: async call => {
      call.onPhysicalModels?.([call.model]);
      active = false;
      return JSON.stringify({ score: 20, verdict: 'revise', findings: [
        { severity: 'major', target: 'docs', flaw: 'Missing details', fix: 'Add details' },
      ] });
    },
    refine: async () => assert.fail('cancelled draft must not start a refiner'),
  });
  assert.equal(result.plan, input.plan);
});

test('native Claude/Codex and cross-CLI Pi routes of the same catalog model are not independent reviewers', async () => {
  const calls: string[] = [];
  const result = await reviewPlanPanel({
    ...input, authorModels: ['claude:claude-opus-5-6', 'codex:gpt-6.3-astra'],
    overrides: { panelSize: 5, maxCycles: 1 },
  }, {
    loadCandidates: async () => [
      'pi:pi-anthropic/claude-opus-5-6', 'pi:pi-openai-codex/gpt-6.3-astra',
      'claude:claude-opus-5-6', 'codex:gpt-6.3-astra', 'other:independent',
    ],
    analyze: async call => {
      calls.push(call.model); call.onPhysicalModels?.([call.model]);
      return JSON.stringify({ score: 100, verdict: 'approve', findings: [] });
    },
    refine: async () => assert.fail('no findings'),
  });
  assert.deepEqual(calls, ['other:independent']);
  assert.match(JSON.stringify(result.cycles), /independent/);
});

test('actual reviewer identity must be observed and agree with the independent requested physical model', async () => {
  for (const actual of [undefined, 'pi:pi-anthropic/claude-opus-5-6', 'other:rerouted-model']) {
    const result = await reviewPlanPanel({
      ...input, authorModels: ['claude:claude-opus-5-6'], overrides: { panelSize: 1, maxCycles: 1 },
    }, {
      loadCandidates: async () => ['other:independent'],
      analyze: async call => {
        if (actual) call.onPhysicalModels?.([actual]);
        return JSON.stringify({ score: 10, verdict: 'revise', findings: [
          { severity: 'blocker', target: 'docs', flaw: 'Wrong', fix: 'Rewrite' },
        ] });
      },
      refine: async () => assert.fail('unverified or rerouted reviewer findings cannot drive refinement'),
    });
    assert.equal(result.plan, input.plan);
    assert.match(JSON.stringify(result.cycles), /Reviewer physical identity/);
  }
});
