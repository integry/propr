import { Redis } from 'ioredis';
import logger from '../utils/logger.js';

const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);
const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/models';
const PRICING_CACHE_KEY = 'pricing:openrouter:v2:data';
const CACHE_TTL_SECONDS = 86400;

interface RedisConnectionOptions {
    host: string;
    port: number;
    maxRetriesPerRequest: number;
    enableReadyCheck: boolean;
}

const connectionOptions: RedisConnectionOptions = {
    host: REDIS_HOST,
    port: REDIS_PORT,
    maxRetriesPerRequest: 3,
    enableReadyCheck: false,
};

export interface ModelPricing {
    prompt: number;
    completion: number;
    cacheRead?: number;
    cacheCreation?: number;
}

interface OpenRouterModel {
    id: string;
    pricing?: {
        prompt?: string;
        completion?: string;
        input_cache_read?: string;
        input_cache_write?: string;
    };
}

interface OpenRouterResponse {
    data?: OpenRouterModel[];
}

const perMillion = (price: number): number => price / 1_000_000;

/**
 * First-party API prices for the models directly supported by ProPR.
 *
 * OpenRouter remains the fallback for community and routed models, but its prices
 * can describe OpenRouter-specific routing rather than the provider API used by a
 * coding agent. Keep these rates aligned with the provider pricing pages.
 *
 * Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 * OpenAI: https://developers.openai.com/api/docs/models/compare
 * Google: https://openrouter.ai/google/gemini-4-hydrogen,
 *         https://openrouter.ai/google/gemini-4-neon,
 *         https://openrouter.ai/google/gemini-4-carbon
 * Gemini Helium estimate: https://cloud.google.com/model-garden/pricing
 */
const OFFICIAL_MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
    // Fable 5.2 cached reads cost 2.5% of input, like Fable 5.1.
    'anthropic/claude-fable-5.2': {
        prompt: perMillion(8), completion: perMillion(40),
        cacheCreation: perMillion(10), cacheRead: perMillion(0.2)
    },
    'anthropic/claude-fable-5.1': {
        prompt: perMillion(10), completion: perMillion(50),
        cacheCreation: perMillion(12.5), cacheRead: perMillion(0.25)
    },
    'anthropic/claude-fable-5': {
        prompt: perMillion(10), completion: perMillion(50),
        cacheCreation: perMillion(12.5), cacheRead: perMillion(1)
    },
    // Opus/Sonnet 5.6 keep the 5.5 prices; on all four, cached reads cost 5% of input.
    'anthropic/claude-opus-5.6': {
        prompt: perMillion(4), completion: perMillion(20),
        cacheCreation: perMillion(5), cacheRead: perMillion(0.2)
    },
    'anthropic/claude-opus-5.5': {
        prompt: perMillion(4), completion: perMillion(20),
        cacheCreation: perMillion(5), cacheRead: perMillion(0.2)
    },
    'anthropic/claude-opus-5': {
        prompt: perMillion(5), completion: perMillion(25),
        cacheCreation: perMillion(6.25), cacheRead: perMillion(0.5)
    },
    'anthropic/claude-opus-4.8': {
        prompt: perMillion(5), completion: perMillion(25),
        cacheCreation: perMillion(6.25), cacheRead: perMillion(0.5)
    },
    'anthropic/claude-opus-4.7': {
        prompt: perMillion(5), completion: perMillion(25),
        cacheCreation: perMillion(6.25), cacheRead: perMillion(0.5)
    },
    'anthropic/claude-opus-4.6': {
        prompt: perMillion(5), completion: perMillion(25),
        cacheCreation: perMillion(6.25), cacheRead: perMillion(0.5)
    },
    'anthropic/claude-opus-4.5': {
        prompt: perMillion(5), completion: perMillion(25),
        cacheCreation: perMillion(6.25), cacheRead: perMillion(0.5)
    },
    'anthropic/claude-sonnet-5': {
        prompt: perMillion(2), completion: perMillion(10),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.2)
    },
    'anthropic/claude-sonnet-5.6': {
        prompt: perMillion(2), completion: perMillion(10),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.1)
    },
    'anthropic/claude-sonnet-5.5': {
        prompt: perMillion(2), completion: perMillion(10),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.1)
    },
    'anthropic/claude-sonnet-4.6': {
        prompt: perMillion(3), completion: perMillion(15),
        cacheCreation: perMillion(3.75), cacheRead: perMillion(0.3)
    },
    'anthropic/claude-sonnet-4.5': {
        prompt: perMillion(3), completion: perMillion(15),
        cacheCreation: perMillion(3.75), cacheRead: perMillion(0.3)
    },
    // Standard rates for prompts up to 100K tokens; longer prompts cost 5x.
    'anthropic/claude-haiku-5.5': {
        prompt: perMillion(0.1), completion: perMillion(0.5),
        cacheCreation: perMillion(0.125), cacheRead: perMillion(0.01)
    },
    'anthropic/claude-haiku-4.5': {
        prompt: perMillion(1), completion: perMillion(5),
        cacheCreation: perMillion(1.25), cacheRead: perMillion(0.1)
    },
    // OpenRouter list prices, verified 2026-12-12: the same as GPT-6.2 Astra.
    'openai/gpt-6.3-astra': {
        prompt: perMillion(8), completion: perMillion(40),
        cacheCreation: perMillion(10), cacheRead: perMillion(0.4)
    },
    // OpenRouter list prices, verified 2026-11-17. Cached reads cost 5% of input.
    'openai/gpt-6.2-astra': {
        prompt: perMillion(8), completion: perMillion(40),
        cacheCreation: perMillion(10), cacheRead: perMillion(0.4)
    },
    'openai/gpt-6.2-sol': {
        prompt: perMillion(2), completion: perMillion(10),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.1)
    },
    'openai/gpt-6-astra': {
        prompt: perMillion(10), completion: perMillion(50),
        cacheCreation: perMillion(12.5), cacheRead: perMillion(1)
    },
    // Standard short-context rates, verified 2026-10-01:
    // https://developers.openai.com/api/docs/pricing
    // Sol 6.1 cached reads intentionally cost $0.10/M (5% of input),
    // while Sol 6 cached reads cost $0.20/M (10% of input).
    'openai/gpt-6.1-sol': {
        prompt: perMillion(2), completion: perMillion(10),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.1)
    },
    // Terra 6.1 cached reads cost $0.05/M (5% of input).
    'openai/gpt-6.1-terra': {
        prompt: perMillion(1), completion: perMillion(5),
        cacheCreation: perMillion(1.25), cacheRead: perMillion(0.05)
    },
    'openai/gpt-6-sol': {
        prompt: perMillion(2), completion: perMillion(10),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.2)
    },
    'openai/gpt-6-luna': {
        prompt: perMillion(0.1), completion: perMillion(0.5),
        cacheCreation: perMillion(0.125), cacheRead: perMillion(0.01)
    },
    'openai/gpt-5.6-sol': {
        prompt: perMillion(4), completion: perMillion(20),
        cacheCreation: perMillion(5), cacheRead: perMillion(0.4)
    },
    'openai/gpt-5.6-terra': {
        prompt: perMillion(2), completion: perMillion(12),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.2)
    },
    'openai/gpt-5.6-luna': {
        prompt: perMillion(0.2), completion: perMillion(1.2),
        cacheCreation: perMillion(0.25), cacheRead: perMillion(0.02)
    },
    'openai/gpt-5.5': {
        prompt: perMillion(5), completion: perMillion(30),
        cacheCreation: perMillion(5), cacheRead: perMillion(0.5)
    },
    'openai/gpt-5.5-pro': {
        prompt: perMillion(30), completion: perMillion(180)
    },
    'openai/gpt-5.4': {
        prompt: perMillion(2.5), completion: perMillion(15),
        cacheCreation: perMillion(2.5), cacheRead: perMillion(0.25)
    },
    'openai/gpt-5.4-pro': {
        prompt: perMillion(30), completion: perMillion(180)
    },
    'openai/gpt-5.4-mini': {
        prompt: perMillion(0.75), completion: perMillion(4.5),
        cacheCreation: perMillion(0.75), cacheRead: perMillion(0.075)
    },
    'openai/gpt-5.4-nano': {
        prompt: perMillion(0.2), completion: perMillion(1.25),
        cacheCreation: perMillion(0.2), cacheRead: perMillion(0.02)
    },
    'openai/gpt-5.3-codex': {
        prompt: perMillion(1.75), completion: perMillion(14),
        cacheCreation: perMillion(1.75), cacheRead: perMillion(0.175)
    },
    'openai/gpt-5.2': {
        prompt: perMillion(1.75), completion: perMillion(14),
        cacheCreation: perMillion(1.75), cacheRead: perMillion(0.175)
    },
    'openai/gpt-5-mini': {
        prompt: perMillion(0.25), completion: perMillion(2),
        cacheCreation: perMillion(0.25), cacheRead: perMillion(0.025)
    },
    'openai/gpt-5-nano': {
        prompt: perMillion(0.05), completion: perMillion(0.4),
        cacheCreation: perMillion(0.05), cacheRead: perMillion(0.005)
    },
    // Gemini 4 Hydrogen, OpenRouter `google/gemini-4-hydrogen` checked
    // 2026-11-13: $1.50/M input, $7.50/M output, cached reads $0.075/M (5% of
    // input). Cache writes are billed as input (Gemini caches implicitly).
    'google/gemini-4-hydrogen': {
        prompt: perMillion(1.5), completion: perMillion(7.5),
        cacheRead: perMillion(0.075)
    },
    // Gemini 4 Neon, OpenRouter `google/gemini-4-neon` checked 2026-11-19:
    // $3/M input, $15/M output, cached reads $0.15/M (5% of input). Cache
    // writes are billed as input (Gemini caches implicitly).
    'google/gemini-4-neon': {
        prompt: perMillion(3), completion: perMillion(15),
        cacheRead: perMillion(0.15)
    },
    // Gemini 4 Carbon, OpenRouter `google/gemini-4-carbon` checked 2026-11-19:
    // $2/M input, $10/M output, cached reads $0.10/M (5% of input). Cache
    // writes are billed as input (Gemini caches implicitly).
    'google/gemini-4-carbon': {
        prompt: perMillion(2), completion: perMillion(10),
        cacheRead: perMillion(0.1)
    },
    // Gemini Helium, Google's standard global API rates for cost estimates only:
    // $1.50/M input, $7.50/M output, $0.075/M cached reads. Not Antigravity plan billing.
    'google/gemini-helium': {
        prompt: perMillion(1.5), completion: perMillion(7.5),
        cacheRead: perMillion(0.075)
    }
};

export function getOfficialModelPricing(modelId: string, _at: Date = new Date()): ModelPricing | null {
    void _at;
    return OFFICIAL_MODEL_PRICING[modelId] ?? null;
}

function parseOptionalPrice(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

export async function getModelPricing(openRouterModelId: string): Promise<ModelPricing | null> {
    const officialPricing = getOfficialModelPricing(openRouterModelId);
    if (officialPricing) return officialPricing;

    const redis = new Redis(connectionOptions);

    try {
        let pricingData = await redis.get(PRICING_CACHE_KEY);

        if (!pricingData) {
            logger.info('Pricing cache miss. Fetching from OpenRouter API...');
            try {
                const response = await fetch(OPENROUTER_API_URL);
                if (!response.ok) {
                    throw new Error(`OpenRouter API error: ${response.statusText}`);
                }
                const data: OpenRouterResponse = await response.json() as OpenRouterResponse;

                const pricingMap: Record<string, ModelPricing> = {};
                if (data && Array.isArray(data.data)) {
                    data.data.forEach((model: OpenRouterModel) => {
                        if (model.pricing) {
                            const cacheRead = parseOptionalPrice(model.pricing.input_cache_read);
                            const cacheCreation = parseOptionalPrice(model.pricing.input_cache_write);
                            pricingMap[model.id] = {
                                prompt: parseFloat(model.pricing.prompt || '0') || 0,
                                completion: parseFloat(model.pricing.completion || '0') || 0,
                                ...(cacheRead !== undefined && { cacheRead }),
                                ...(cacheCreation !== undefined && { cacheCreation })
                            };
                        }
                    });
                }

                pricingData = JSON.stringify(pricingMap);
                await redis.setex(PRICING_CACHE_KEY, CACHE_TTL_SECONDS, pricingData);
                logger.info('Updated OpenRouter pricing cache.');
            } catch (apiError) {
                logger.error({ error: (apiError as Error).message }, 'Failed to fetch OpenRouter pricing');
                return null;
            }
        }

        const pricingMap: Record<string, ModelPricing> = JSON.parse(pricingData);
        return pricingMap[openRouterModelId] || null;

    } catch (error) {
        logger.error({ error: (error as Error).message }, 'Error in getModelPricing');
        return null;
    } finally {
        await redis.quit();
    }
}
