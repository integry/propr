import { test, describe } from 'node:test';
import assert from 'node:assert';

/**
 * Test suite for ultrafix and PR review settings.
 *
 * Tests cover:
 * - CLI parseSettingValue validation for new keys
 * - VALID_SETTING_KEYS includes new keys
 * - isValidSettingKey type guard for new keys
 * - Boundary validation for numeric settings
 */

import {
  VALID_SETTING_KEYS,
  isValidSettingKey,
  parseSettingValue,
} from '../packages/cli/src/api/settings.js';

describe('VALID_SETTING_KEYS includes new ultrafix keys', () => {
  test('should include pr_review_model', () => {
    assert.ok(VALID_SETTING_KEYS.includes('pr_review_model'));
  });

  test('should include model_reasoning_level', () => {
    assert.ok(VALID_SETTING_KEYS.includes('model_reasoning_level'));
  });

  test('should include ultrafix_rating_goal', () => {
    assert.ok(VALID_SETTING_KEYS.includes('ultrafix_rating_goal'));
  });

  test('should include ultrafix_max_cycles', () => {
    assert.ok(VALID_SETTING_KEYS.includes('ultrafix_max_cycles'));
  });

  test('should include ultrafix_pause_seconds', () => {
    assert.ok(VALID_SETTING_KEYS.includes('ultrafix_pause_seconds'));
  });

  test('should include PR review context settings', () => {
    assert.ok(VALID_SETTING_KEYS.includes('pr_review_context_enabled'));
    assert.ok(VALID_SETTING_KEYS.includes('pr_review_context_model'));
    assert.ok(VALID_SETTING_KEYS.includes('pr_review_max_context_tokens'));
  });

  test('should keep expected setting keys valid', () => {
    const expectedKeys = [
      'pr_review_model',
      'model_reasoning_level',
      'ultrafix_rating_goal',
      'ultrafix_max_cycles',
      'ultrafix_pause_seconds',
    ];

    for (const key of expectedKeys) {
      assert.ok(VALID_SETTING_KEYS.includes(key));
    }
  });
});

describe('isValidSettingKey for new keys', () => {
  test('pr_review_model is valid', () => {
    assert.ok(isValidSettingKey('pr_review_model'));
  });

  test('model_reasoning_level is valid', () => {
    assert.ok(isValidSettingKey('model_reasoning_level'));
  });

  test('ultrafix_rating_goal is valid', () => {
    assert.ok(isValidSettingKey('ultrafix_rating_goal'));
  });

  test('ultrafix_max_cycles is valid', () => {
    assert.ok(isValidSettingKey('ultrafix_max_cycles'));
  });

  test('ultrafix_pause_seconds is valid', () => {
    assert.ok(isValidSettingKey('ultrafix_pause_seconds'));
  });

  test('unknown_key is not valid', () => {
    assert.ok(!isValidSettingKey('unknown_key'));
  });
});

describe('parseSettingValue for pr_review_model', () => {
  test('should accept any string value', () => {
    assert.strictEqual(parseSettingValue('pr_review_model', 'claude-opus-4-6'), 'claude-opus-4-6');
  });

  test('should accept empty string', () => {
    assert.strictEqual(parseSettingValue('pr_review_model', ''), '');
  });
});

describe('parseSettingValue for PR review context', () => {
  test('parses the enable switch', () => {
    assert.strictEqual(parseSettingValue('pr_review_context_enabled', 'false'), false);
  });

  test('accepts automatic and explicit context token limits', () => {
    assert.strictEqual(parseSettingValue('pr_review_max_context_tokens', '0'), 0);
    assert.strictEqual(parseSettingValue('pr_review_max_context_tokens', '200000'), 200000);
  });

  test('rejects context token limits below the supported explicit minimum', () => {
    assert.throws(
      () => parseSettingValue('pr_review_max_context_tokens', '9999'),
      /must be 0 \(no legacy cap\) or an integer between 10000 and 2000000/,
    );
  });

  test('accepts review context budget percentages in 10% increments', () => {
    assert.ok(VALID_SETTING_KEYS.includes('pr_review_context_budget_percent'));
    assert.strictEqual(parseSettingValue('pr_review_context_budget_percent', '10'), 10);
    assert.strictEqual(parseSettingValue('pr_review_context_budget_percent', '100'), 100);
    assert.strictEqual(parseSettingValue('pr_review_context_budget_percent', '60%'), 60);
  });

  test('rejects unsupported review context budget percentages', () => {
    for (const invalid of ['0', '5', '15', '110', '50.5', 'abc', '-10']) {
      assert.throws(
        () => parseSettingValue('pr_review_context_budget_percent', invalid),
        /must be one of 10, 20, 30, 40, 50, 60, 70, 80, 90, 100/,
        invalid,
      );
    }
  });
});

describe('parseSettingValue for ultrafix_rating_goal', () => {
  test('should parse valid value 7', () => {
    assert.strictEqual(parseSettingValue('ultrafix_rating_goal', '7'), 7);
  });

  test('should accept minimum value 1', () => {
    assert.strictEqual(parseSettingValue('ultrafix_rating_goal', '1'), 1);
  });

  test('should accept maximum value 10', () => {
    assert.strictEqual(parseSettingValue('ultrafix_rating_goal', '10'), 10);
  });

  test('should reject value 0', () => {
    assert.throws(() => parseSettingValue('ultrafix_rating_goal', '0'), /must be a number between 1 and 10/);
  });

  test('should reject value 11', () => {
    assert.throws(() => parseSettingValue('ultrafix_rating_goal', '11'), /must be a number between 1 and 10/);
  });

  test('should reject non-numeric value', () => {
    assert.throws(() => parseSettingValue('ultrafix_rating_goal', 'abc'), /must be a positive integer between 1 and 10/);
  });

  test('should reject negative value', () => {
    assert.throws(() => parseSettingValue('ultrafix_rating_goal', '-1'), /must be a positive integer between 1 and 10/);
  });
});

describe('parseSettingValue for ultrafix_max_cycles', () => {
  test('should parse valid value 5', () => {
    assert.strictEqual(parseSettingValue('ultrafix_max_cycles', '5'), 5);
  });

  test('should accept minimum value 1', () => {
    assert.strictEqual(parseSettingValue('ultrafix_max_cycles', '1'), 1);
  });

  test('should accept large values (no upper limit)', () => {
    assert.strictEqual(parseSettingValue('ultrafix_max_cycles', '10000'), 10000);
  });

  test('should reject value 0', () => {
    assert.throws(() => parseSettingValue('ultrafix_max_cycles', '0'), /must be a positive integer/);
  });

  test('should reject non-numeric value', () => {
    assert.throws(() => parseSettingValue('ultrafix_max_cycles', 'xyz'), /must be a positive integer/);
  });
});

describe('parseSettingValue for ultrafix_pause_seconds', () => {
  test('should parse valid value 60', () => {
    assert.strictEqual(parseSettingValue('ultrafix_pause_seconds', '60'), 60);
  });

  test('should accept minimum value 0', () => {
    assert.strictEqual(parseSettingValue('ultrafix_pause_seconds', '0'), 0);
  });

  test('should accept large values (no upper limit)', () => {
    assert.strictEqual(parseSettingValue('ultrafix_pause_seconds', '86400'), 86400);
  });

  test('should reject value -1', () => {
    assert.throws(() => parseSettingValue('ultrafix_pause_seconds', '-1'), /must be a non-negative integer/);
  });

  test('should reject non-numeric value', () => {
    assert.throws(() => parseSettingValue('ultrafix_pause_seconds', 'abc'), /must be a non-negative integer/);
  });
});

describe('Ultrafix escalation CLI settings', () => {
  test('parses the instance toggle, ordered model list, patience, and N=0', () => {
    assert.equal(parseSettingValue('ultrafix_escalation_enabled', 'false'), false);
    assert.deepEqual(parseSettingValue('ultrafix_escalation_models', '["codex:gpt-6-astra","claude:claude-opus-5-5"]'), ['codex:gpt-6-astra', 'claude:claude-opus-5-5']);
    assert.equal(parseSettingValue('ultrafix_escalation_patience', '4'), 4);
    assert.equal(parseSettingValue('ultrafix_escalation_max_reasoning_levels', '0'), 0);
    assert.throws(() => parseSettingValue('ultrafix_escalation_patience', '0'));
    assert.throws(() => parseSettingValue('ultrafix_escalation_models', '[" "]'));
    for (const key of ['ultrafix_escalation_enabled', 'ultrafix_escalation_models', 'ultrafix_escalation_patience', 'ultrafix_escalation_max_reasoning_levels']) assert.equal(isValidSettingKey(key), true);
  });
});

describe('Ultrafix stall limit setting', () => {
  test('the CLI accepts ultrafix_stall_limit as a non-negative integer, 0 turning the stop off', () => {
    assert.ok(VALID_SETTING_KEYS.includes('ultrafix_stall_limit'));
    assert.equal(isValidSettingKey('ultrafix_stall_limit'), true);
    assert.equal(parseSettingValue('ultrafix_stall_limit', '4'), 4);
    assert.equal(parseSettingValue('ultrafix_stall_limit', '0'), 0);
    assert.throws(() => parseSettingValue('ultrafix_stall_limit', '-1'), /must be a non-negative integer/);
    assert.throws(() => parseSettingValue('ultrafix_stall_limit', '2.5'), /must be a non-negative integer/);
  });

  test('the stall limit is listed with the other Ultrafix settings in the settings catalog', async () => {
    const { SETTINGS_CATALOG } = await import('../packages/api/mcp/settingsCatalog.js');
    const entry = SETTINGS_CATALOG.find(setting => setting.id === 'ultrafix.stall_limit');
    assert.ok(entry);
    assert.equal(entry.ui, 'Settings → Ultrafix & escalation → Ultrafix');
    assert.ok(entry.aliases.includes('ultrafix_stall_limit'));
  });
});
