import type { AnalyzeOptions } from '../agents/types.js';
import { getModelHardLimit } from '../config/modelLimits.js';
import { estimateTokens } from '../utils/tokenCalculation.js';
import type { SyntheticPhysicalSelection } from './syntheticRoutingTypes.js';
import { DEFAULT_OUTPUT_RESERVE_TOKENS } from './syntheticTaskTokens.js';

type AnalysisRequest = { prompt: string; options: AnalyzeOptions };
export type PrepareAnalysis = (selection: SyntheticPhysicalSelection) => Promise<AnalysisRequest>;

export function estimateAnalysisTokens(prompt: string, options: AnalyzeOptions): number {
  return estimateTokens(prompt + (options.context || '')) + DEFAULT_OUTPUT_RESERVE_TOKENS;
}

/** Preserve the hard admission limit without imposing one member's fitted size on later attempts. */
export async function fitAnalysis(selection: SyntheticPhysicalSelection, prepare: PrepareAnalysis): Promise<AnalysisRequest> {
  const request = await prepare(selection);
  const required = Math.max(selection.requiredTokens, estimateAnalysisTokens(request.prompt, request.options));
  const limit = getModelHardLimit(`${selection.physicalAgentAlias}:${selection.physicalModel}`);
  if (required > limit) throw new Error(`Member context window ${limit} is below fitted request requirement ${required}`);
  selection.requiredTokens = required; // Per-attempt diagnostic, not the next member's minimum.
  return request;
}
