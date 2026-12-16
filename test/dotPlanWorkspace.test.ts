import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDotPlanSnapshot, DOT_PLAN_MAX_BYTES, validateDotPlanOutput, type DotPlanInput } from '../packages/core/src/services/taskPlanning/dotPlanWorkspace.js';

const prompt = 'Plan a widget update.';
const snapshotOf = (input: DotPlanInput) => createDotPlanSnapshot(input, prompt);
const generate = { kind: 'generate' } as const;
const task = (title: string) => ({ title, body: `Why ${title} matters`, implementation: `Make the ${title} update.` });
const json = (value: unknown) => JSON.stringify(value);
const result = (input: DotPlanInput, files: unknown) => validateDotPlanOutput(input, prompt, snapshotOf(input).inputDigest, files);

test('snapshots only the mode-specific planner input, never other workspace data', () => {
  const unrelated = { kind: 'generate' as const, githubToken: 'SCOPED', metadata: { neverSerialize: true }, files: { '.git/config': 'private' } };
  const clean = snapshotOf(generate);
  assert.deepEqual(snapshotOf(unrelated), clean);
  assert.deepEqual(clean.files.map(file => file.path), ['validate-plan.mjs']);
  assert.deepEqual(snapshotOf({ kind: 'import', source: 'source' }).files.slice(1), [{ path: 'source.json', text: 'source' }]);
  assert.deepEqual(snapshotOf({ kind: 'repair', original: 'original' }).files.slice(1), [
    { path: 'plan.json', text: 'original' },
    { path: 'original.txt', text: 'original' },
  ]);
});

test('different scratch inputs or modes cannot accept an old result', async () => {
  const first = snapshotOf({ kind: 'import', source: 'original' });
  assert.notEqual(snapshotOf(generate).inputDigest, createDotPlanSnapshot(generate, 'Different plan').inputDigest);
  await assert.rejects(() => validateDotPlanOutput(generate, 'Different plan', snapshotOf(generate).inputDigest, []), /digest mismatch/u);
  assert.notEqual(first.inputDigest, snapshotOf({ kind: 'import', source: 'new' }).inputDigest);
  const old = snapshotOf({ kind: 'repair', original: 'original' });
  assert.notEqual(old.inputDigest, snapshotOf({ kind: 'repair', original: 'original', document: true }).inputDigest);
  await assert.rejects(() => validateDotPlanOutput(generate, prompt, first.inputDigest, []), /digest mismatch/u);
});

test('returns allowed files in plan order after running ProPR plan validation', async () => {
  const first = { path: 'tasks/001.json', text: json({ ...task('First'), id: 'one' }) };
  const second = { path: 'tasks/002.json', text: json({ ...task('Second'), dependsOn: ['one'] }) };
  const out = await result(generate, [second, first]);
  assert.equal(out.kind, 'plan');
  if (out.kind !== 'plan') return;
  assert.equal(out.taskCount, 2);
  assert.deepEqual(out.files, [first, second]);
  assert.deepEqual(JSON.parse(out.planText).map((item: { title: string }) => item.title), ['First', 'Second']);
  await assert.rejects(() => result(generate, [first, { ...second, text: json({ ...task('Second'), dependsOn: ['missing'] }) }]), /validation/u);
});

test('rejects changed input files, traversal, extra files, duplicates and gaps', async () => {
  const text = json(task('First'));
  for (const path of ['.git/config', 'original.txt', 'source.json', 'validate-plan.mjs', 'plan.json', '../tasks/001.json', 'tasks/../001.json', 'tasks\\001.json', 'tasks/001.json\n', 'tasks/002.json']) {
    await assert.rejects(() => result(generate, [{ path, text }]), /path|consecutive/u, path);
  }
  await assert.rejects(() => result(generate, Array(2).fill({ path: 'tasks/001.json', text })), /duplicate/u);
  await assert.rejects(() => result(generate, Array(201).fill({ path: 'tasks/001.json', text })), /count/u);
});

test('bounds aggregate multibyte text and rejects invalid Unicode', async () => {
  assert.throws(() => snapshotOf({ kind: 'import', source: '€'.repeat(DOT_PLAN_MAX_BYTES / 2) }), /limit/u);
  assert.throws(() => snapshotOf({ kind: 'import', source: '\ud800' }), /Unicode/u);
  await assert.rejects(() => result(generate, [
    { path: 'tasks/001.json', text: '€'.repeat(DOT_PLAN_MAX_BYTES / 5) },
    { path: 'tasks/002.json', text: '€'.repeat(DOT_PLAN_MAX_BYTES / 5) },
  ]), /limit/u);
  await assert.rejects(() => result(generate, [{ path: 'tasks/001.json', text: 17 }]), /non-text/u);
});

test('allows an honest empty import but not an empty generated plan', async () => {
  assert.deepEqual(await result({ kind: 'import', source: 'nothing' }, []), { kind: 'no-import-items' });
  await assert.rejects(() => result(generate, []), /consecutive/u);
});

test('validates repair against the trusted original and rejects source edits', async () => {
  const original = json([task('First')]);
  const repair = { kind: 'repair', original } as const;
  const file = { path: 'plan.json', text: original };
  const out = await result(repair, [file]);
  assert.equal(out.kind, 'plan');
  await assert.rejects(() => result(repair, [{ ...file, text: json([task('Edited')]) }]), /validation/u);
  await assert.rejects(() => result(repair, [{ ...file, path: 'original.txt' }]), /unexpected/i);
  await assert.rejects(() => result(repair, []), /no plan/u);
});

test('retains the document repair contract and fails closed on invalid salvage mode', async () => {
  const original = json({ action: 'refine', summary: 'Checked', plan: [task('First')] });
  const doc = { kind: 'repair', original, document: true } as const;
  const out = await result(doc, [{ path: 'plan.json', text: original }]);
  assert.equal(out.kind, 'plan');
  assert.throws(() => snapshotOf({ kind: 'repair', original, salvage: true }), /document mode/u);
});
