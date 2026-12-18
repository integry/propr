import { DOT_AGENT_PROMPT_MAX_BYTES } from '@propr/shared';
import type { ReviewPromptBudgetResult } from './reviewPromptBuilder.js';

export function fitDotReviewPrompt(fit: (limit: number) => ReviewPromptBudgetResult, initialLimit: number): ReviewPromptBudgetResult {
    let limit = initialLimit;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const fitted = fit(limit);
        const bytes = Buffer.byteLength(JSON.stringify(fitted.prompt));
        if (bytes <= DOT_AGENT_PROMPT_MAX_BYTES) return fitted;
        // Refit through the normal whole-file trimmer, preserving its omission evidence.
        limit = Math.floor(Math.min(limit, fitted.estimatedTokens) * DOT_AGENT_PROMPT_MAX_BYTES / bytes * 0.9);
    }
    throw new Error('Review context exceeds the Dot handoff limit. Use a configured local reviewer or split the review.');
}
