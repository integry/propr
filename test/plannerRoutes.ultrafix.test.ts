import { after, describe, test } from 'node:test';
import assert from 'node:assert';

const {
  buildUpdatedExecutionConfig,
  mergeExecutionContextConfig
} = await import('../packages/api/routes/plannerRoutes.ts');
const { closeConnection } = await import('@propr/core');

after(async () => {
  await closeConnection();
});

describe('plannerRoutes ultrafix execution config updates', () => {
  test('numeric runUltrafix values follow the same normalization rules as issue updates', () => {
    const updated = buildUpdatedExecutionConfig(
      {
        useEpic: false,
        autoMerge: false,
      },
      {
        runUltrafix: 1,
        ultrafixGoal: 8,
      }
    );

    assert.deepStrictEqual(updated, {
      useEpic: false,
      autoMerge: false,
      runUltrafix: true,
      ultrafixGoal: 8,
      ultrafixMaxCycles: undefined,
    });
  });

  test('planner-level ultrafix overrides are rejected unless ultrafix ends enabled', () => {
    assert.throws(
      () => buildUpdatedExecutionConfig(
        {
          useEpic: false,
          autoMerge: false,
          runUltrafix: false,
        },
        {
          ultrafixGoal: 8,
        }
      ),
      /runUltrafix must be true when ultrafixGoal or ultrafixMaxCycles is set/
    );
  });

  test('clearing draft ultrafix goal does not implicitly enable ultrafix', () => {
    const updated = buildUpdatedExecutionConfig(
      {
        useEpic: false,
        autoMerge: false,
        runUltrafix: false,
        ultrafixGoal: 7,
        ultrafixMaxCycles: 4,
      },
      {
        ultrafixGoal: null,
      }
    );

    assert.deepStrictEqual(updated, {
      useEpic: false,
      autoMerge: false,
      runUltrafix: false,
      ultrafixGoal: null,
      ultrafixMaxCycles: null,
    });
  });

  test('rejects contradictory draft ultrafix payloads', () => {
    assert.throws(
      () => buildUpdatedExecutionConfig(
        {
          runUltrafix: false,
        },
        {
          runUltrafix: false,
          ultrafixGoal: 5,
        }
      ),
      /runUltrafix cannot be false when ultrafixGoal or ultrafixMaxCycles is set/
    );
  });

  test('rejects persisted disabled draft ultrafix state when a patch only changes the goal', () => {
    assert.throws(
      () => buildUpdatedExecutionConfig(
        {
          runUltrafix: false,
          ultrafixGoal: null,
          ultrafixMaxCycles: null,
        },
        {
          ultrafixGoal: 5,
        }
      ),
      /runUltrafix must be true when ultrafixGoal or ultrafixMaxCycles is set/
    );
  });

  test('null runUltrafix clears draft ultrafix state and dependent overrides', () => {
    const updated = buildUpdatedExecutionConfig(
      {
        runUltrafix: true,
        ultrafixGoal: 7,
        ultrafixMaxCycles: 4,
      },
      {
        runUltrafix: null,
      }
    );

    assert.deepStrictEqual(updated, {
      runUltrafix: undefined,
      ultrafixGoal: null,
      ultrafixMaxCycles: null,
    });
  });

  test('the plan Ultrafix validation mode is stored, kept, cleared and validated', () => {
    const set = buildUpdatedExecutionConfig({ runUltrafix: true }, { ultrafixValidation: 'static' });
    assert.strictEqual(set.ultrafixValidation, 'static');
    // Absent keeps the stored mode; it needs no Ultrafix opt-in of its own.
    assert.strictEqual(buildUpdatedExecutionConfig({ ultrafixValidation: 'off' }, { autoMerge: true }).ultrafixValidation, 'off');
    const cleared = buildUpdatedExecutionConfig({ ultrafixValidation: 'static' }, { ultrafixValidation: null });
    assert.strictEqual(cleared.ultrafixValidation, null);
    assert.strictEqual('ultrafixValidation' in mergeExecutionContextConfig(JSON.stringify({ ultrafixValidation: 'static' }), cleared), false,
      'a cleared mode is not stored, so the instance value applies');
    assert.throws(
      () => buildUpdatedExecutionConfig({}, { ultrafixValidation: 'always' }),
      /ultrafixValidation must be one of off, static, on_stall, got 'always'/
    );
  });

  test('execution settings persistence preserves unrelated context_config keys', () => {
    const merged = mergeExecutionContextConfig(
      JSON.stringify({
        customFlag: 'keep-me',
        executionMetadata: { source: 'planner' },
        runUltrafix: true,
      }),
      {
        runUltrafix: false,
        ultrafixGoal: null,
        ultrafixMaxCycles: null,
      }
    );

    assert.deepStrictEqual(merged, {
      customFlag: 'keep-me',
      executionMetadata: { source: 'planner' },
      runUltrafix: false,
      ultrafixGoal: null,
      ultrafixMaxCycles: null,
    });
  });
});
