import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import {
  getModelPricing,
  getOfficialModelPricing,
} from '../packages/core/src/services/pricingService.js';
import { calculateCostWithCachePricing } from '../packages/core/src/utils/tokenCalculation.js';
import { getOpenRouterId } from '../packages/core/src/config/modelAliases.js';

after(async () => {
  const { db } = await import('../packages/core/src/db/connection.js');
  await db.destroy();
});

describe('provider API pricing', () => {
  test('uses the published Claude Fable 5.2 rates, with cache reads at 2.5% of input', async () => {
    const pricing = getOfficialModelPricing('anthropic/claude-fable-5.2');

    assert.deepStrictEqual(pricing, {
      prompt: 8 / 1_000_000,
      completion: 40 / 1_000_000,
      cacheCreation: 10 / 1_000_000,
      cacheRead: 0.2 / 1_000_000,
    });
    assert.ok(Math.abs(pricing!.cacheRead! / pricing!.prompt - 0.025) < 1e-12);
    assert.strictEqual(await getModelPricing('anthropic/claude-fable-5.2'), pricing);
  });

  test('uses the published Claude Fable 5.1 rates, including prompt cache prices', async () => {
    const pricing = getOfficialModelPricing('anthropic/claude-fable-5.1');

    assert.deepStrictEqual(pricing, {
      prompt: 10 / 1_000_000,
      completion: 50 / 1_000_000,
      cacheCreation: 12.5 / 1_000_000,
      cacheRead: 0.25 / 1_000_000,
    });
    assert.strictEqual(
      await getModelPricing('anthropic/claude-fable-5.1'),
      pricing,
      'official pricing should resolve without relying on the OpenRouter cache',
    );
  });

  test('uses the published Claude Fable 5 rates, including prompt cache prices', () => {
    assert.deepStrictEqual(getOfficialModelPricing('anthropic/claude-fable-5'), {
      prompt: 10 / 1_000_000,
      completion: 50 / 1_000_000,
      cacheCreation: 12.5 / 1_000_000,
      cacheRead: 1 / 1_000_000,
    });
  });

  test('prices alias-configured Fable agents at the Fable rates', () => {
    const expected = {
      fable: 'anthropic/claude-fable-5.2',
      fable52: 'anthropic/claude-fable-5.2',
      'claude-fable': 'anthropic/claude-fable-5.2',
      fable51: 'anthropic/claude-fable-5.1',
      'claude-fable-5-1': 'anthropic/claude-fable-5.1',
      fable5: 'anthropic/claude-fable-5',
      'fable-5': 'anthropic/claude-fable-5',
    };

    for (const [alias, openRouterId] of Object.entries(expected)) {
      assert.strictEqual(getOpenRouterId(alias), openRouterId, `alias ${alias} should price as ${openRouterId}`);
      assert.deepStrictEqual(
        getOfficialModelPricing(getOpenRouterId(alias)),
        getOfficialModelPricing(openRouterId),
        `alias ${alias} should not fall back to default pricing`,
      );
    }
  });

  test('prices a cache-heavy Fable run using each reported token category', () => {
    const pricing = getOfficialModelPricing('anthropic/claude-fable-5');
    assert.ok(pricing);

    const cost = calculateCostWithCachePricing('claude-fable-5', {
      inputTokens: 355,
      outputTokens: 132_540,
      cacheCreationTokens: 293_413,
      cacheReadTokens: 31_285_815,
      totalInputWithCache: 31_579_583,
      totalTokens: 31_712_123,
    }, pricing);

    assert.ok(Math.abs(cost - 41.5840275) < 1e-10);
  });

  test('uses the published Claude Opus 5.6 and Sonnet 5.6 rates, including prompt cache prices', async () => {
    const opus = getOfficialModelPricing('anthropic/claude-opus-5.6');
    const sonnet = getOfficialModelPricing('anthropic/claude-sonnet-5.6');

    assert.deepStrictEqual(opus, {
      prompt: 4 / 1_000_000,
      completion: 20 / 1_000_000,
      cacheCreation: 5 / 1_000_000,
      cacheRead: 0.2 / 1_000_000,
    });
    assert.deepStrictEqual(sonnet, {
      prompt: 2 / 1_000_000,
      completion: 10 / 1_000_000,
      cacheCreation: 2.5 / 1_000_000,
      cacheRead: 0.1 / 1_000_000,
    });
    assert.strictEqual(await getModelPricing('anthropic/claude-opus-5.6'), opus);
    assert.strictEqual(await getModelPricing('anthropic/claude-sonnet-5.6'), sonnet);
  });

  test('uses the published Claude Opus 5.5 rates, including prompt cache prices', async () => {
    const pricing = getOfficialModelPricing('anthropic/claude-opus-5.5');

    assert.deepStrictEqual(pricing, {
      prompt: 4 / 1_000_000,
      completion: 20 / 1_000_000,
      cacheCreation: 5 / 1_000_000,
      cacheRead: 0.2 / 1_000_000,
    });
    assert.strictEqual(
      await getModelPricing('anthropic/claude-opus-5.5'),
      pricing,
      'official pricing should resolve without relying on the OpenRouter cache',
    );
  });

  test('uses the permanent published Claude Sonnet 5 rates', () => {
    const pricing = getOfficialModelPricing('anthropic/claude-sonnet-5');

    assert.strictEqual(pricing?.prompt, 2 / 1_000_000);
    assert.strictEqual(pricing?.completion, 10 / 1_000_000);
  });

  test('uses the published Claude Sonnet 5.5 rates, including prompt cache prices', async () => {
    const pricing = getOfficialModelPricing('anthropic/claude-sonnet-5.5');

    assert.deepStrictEqual(pricing, {
      prompt: 2 / 1_000_000,
      completion: 10 / 1_000_000,
      cacheCreation: 2.5 / 1_000_000,
      cacheRead: 0.1 / 1_000_000,
    });
    assert.strictEqual(
      await getModelPricing('anthropic/claude-sonnet-5.5'),
      pricing,
      'official pricing should resolve without relying on the OpenRouter cache',
    );
  });

  test('uses the published Claude Haiku 5.5 short-prompt rates, including prompt cache prices', async () => {
    const pricing = getOfficialModelPricing('anthropic/claude-haiku-5.5');

    assert.deepStrictEqual(pricing, {
      prompt: 0.1 / 1_000_000,
      completion: 0.5 / 1_000_000,
      cacheCreation: 0.125 / 1_000_000,
      cacheRead: 0.01 / 1_000_000,
    });
    assert.strictEqual(
      await getModelPricing('anthropic/claude-haiku-5.5'),
      pricing,
      'official pricing should resolve without relying on the OpenRouter cache',
    );
  });

  test('uses model-specific OpenAI cached-input pricing', () => {
    const pricing = getOfficialModelPricing('openai/gpt-5.6-sol');
    assert.ok(pricing);

    const cost = calculateCostWithCachePricing('gpt-5.6-sol', {
      inputTokens: 50,
      outputTokens: 25,
      cacheCreationTokens: 0,
      cacheReadTokens: 50,
      totalInputWithCache: 100,
      totalTokens: 125,
    }, pricing);

    assert.ok(Math.abs(cost - 0.00072) < 1e-12);
  });

  test('prices GPT-6.3 Astra at the GPT-6.2 Astra rates', () => {
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6.3-astra'), {
      prompt: 8 / 1_000_000,
      completion: 40 / 1_000_000,
      cacheCreation: 10 / 1_000_000,
      cacheRead: 0.4 / 1_000_000,
    });
  });

  test('uses the OpenRouter list rates for GPT-6.2 Astra and GPT-6.2 Sol', () => {
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6.2-astra'), {
      prompt: 8 / 1_000_000,
      completion: 40 / 1_000_000,
      cacheCreation: 10 / 1_000_000,
      cacheRead: 0.4 / 1_000_000,
    });
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6.2-sol'), {
      prompt: 2 / 1_000_000,
      completion: 10 / 1_000_000,
      cacheCreation: 2.5 / 1_000_000,
      cacheRead: 0.1 / 1_000_000,
    });
  });

  test('uses the published GPT-6 Astra API and cache rates', () => {
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6-astra'), {
      prompt: 10 / 1_000_000,
      completion: 50 / 1_000_000,
      cacheCreation: 12.5 / 1_000_000,
      cacheRead: 1 / 1_000_000,
    });
  });

  test('uses the published GPT-6 Sol-family API and cache rates', () => {
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6.1-sol'), {
      prompt: 2 / 1_000_000,
      completion: 10 / 1_000_000,
      cacheCreation: 2.5 / 1_000_000,
      cacheRead: 0.1 / 1_000_000,
    });
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6.1-terra'), {
      prompt: 1 / 1_000_000,
      completion: 5 / 1_000_000,
      cacheCreation: 1.25 / 1_000_000,
      cacheRead: 0.05 / 1_000_000,
    });
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6-sol'), {
      prompt: 2 / 1_000_000,
      completion: 10 / 1_000_000,
      cacheCreation: 2.5 / 1_000_000,
      cacheRead: 0.2 / 1_000_000,
    });
    assert.deepStrictEqual(getOfficialModelPricing('openai/gpt-6-luna'), {
      prompt: 0.1 / 1_000_000,
      completion: 0.5 / 1_000_000,
      cacheCreation: 0.125 / 1_000_000,
      cacheRead: 0.01 / 1_000_000,
    });
  });

  test('prices Gemini 4 Hydrogen at the published OpenRouter rates through model resolution', async () => {
    const modelId = getOpenRouterId('antigravity-gemini-4-hydrogen');
    assert.strictEqual(modelId, 'google/gemini-4-hydrogen');
    assert.strictEqual(getOpenRouterId('antigravity-gemini-4-hydrogen-xhigh'), modelId);
    const pricing = await getModelPricing(modelId);
    assert.deepStrictEqual(pricing, {
      prompt: 1.5 / 1_000_000,
      completion: 7.5 / 1_000_000,
      cacheRead: 0.075 / 1_000_000,
    });
    assert.strictEqual(pricing, getOfficialModelPricing(modelId));
  });

  test('prices Gemini 4 Neon at the published OpenRouter rates through model resolution', async () => {
    const modelId = getOpenRouterId('antigravity-gemini-4-neon');
    assert.strictEqual(modelId, 'google/gemini-4-neon');
    assert.strictEqual(getOpenRouterId('antigravity-gemini-4-neon-xhigh'), modelId);
    const pricing = await getModelPricing(modelId);
    assert.deepStrictEqual(pricing, {
      prompt: 3 / 1_000_000,
      completion: 15 / 1_000_000,
      cacheRead: 0.15 / 1_000_000,
    });
    assert.strictEqual(pricing, getOfficialModelPricing(modelId));
  });

  test('prices Gemini 4 Carbon at the published OpenRouter rates through model resolution', async () => {
    const modelId = getOpenRouterId('antigravity-gemini-4-carbon');
    assert.strictEqual(modelId, 'google/gemini-4-carbon');
    assert.strictEqual(getOpenRouterId('antigravity-gemini-4-carbon-high'), modelId);
    const pricing = await getModelPricing(modelId);
    assert.deepStrictEqual(pricing, {
      prompt: 2 / 1_000_000,
      completion: 10 / 1_000_000,
      cacheRead: 0.1 / 1_000_000,
    });
    assert.strictEqual(pricing, getOfficialModelPricing(modelId));
  });

  test('prices Gemini Helium at the published OpenRouter rates through model resolution', async () => {
    const modelId = getOpenRouterId('antigravity-gemini-helium');
    assert.strictEqual(modelId, 'google/gemini-helium');
    assert.strictEqual(getOpenRouterId('antigravity-gemini-helium-high'), modelId);
    const pricing = await getModelPricing(modelId);
    assert.deepStrictEqual(pricing, {
      prompt: 1.5 / 1_000_000,
      completion: 7.5 / 1_000_000,
      cacheRead: 0.075 / 1_000_000,
    });
    assert.strictEqual(pricing, getOfficialModelPricing(modelId));
  });

  test('preserves Sol-specific cached-read costs through model resolution', async () => {
    // Standard short-context pricing: https://developers.openai.com/api/docs/pricing
    for (const [model, expectedCost] of [
      ['gpt-6.2-sol', 0.023],
      ['gpt-6.1-sol', 0.023],
      ['gpt-6.1-terra', 0.0115],
      ['gpt-6-sol', 0.028],
    ] as const) {
      const modelId = getOpenRouterId(model);
      assert.strictEqual(modelId, `openai/${model}`);
      const pricing = await getModelPricing(modelId);
      assert.strictEqual(pricing, getOfficialModelPricing(modelId));
      assert.ok(pricing);

      const cost = calculateCostWithCachePricing(model, {
        inputTokens: 1_000,
        outputTokens: 1_000,
        cacheCreationTokens: 2_400,
        cacheReadTokens: 50_000,
        totalInputWithCache: 53_400,
        totalTokens: 54_400,
      }, pricing);
      assert.ok(Math.abs(cost - expectedCost) < 1e-12, `${model} cost was ${cost}`);
    }
  });
});
