import { antigravitySupportedModel, type SyntheticAgentConfig } from '@propr/shared';
import type { Agent, AnalyzeOptions } from '../agents/types.js';
import { getModelHardLimit } from '../config/modelLimits.js';
import { estimateTokens } from '../utils/tokenCalculation.js';
import { SyntheticPoolExhaustedError, type SyntheticPhysicalSelection } from './syntheticRoutingTypes.js';
import { DEFAULT_OUTPUT_RESERVE_TOKENS } from './syntheticTaskTokens.js';

type AnalysisRequest = { prompt: string; options: AnalyzeOptions };
export type PrepareAnalysis = (selection: SyntheticPhysicalSelection) => Promise<AnalysisRequest>;

export function estimateAnalysisTokens(prompt: string, options: AnalyzeOptions): number {
  return estimateTokens(prompt + (options.context || '')) + DEFAULT_OUTPUT_RESERVE_TOKENS;
}

type LiveReviewRoute = {
  pools(): Promise<SyntheticAgentConfig[]>;
  direct(alias: string): Agent | undefined;
};

export function revokedReviewPool(alias: string, model: string, callId: string): SyntheticPoolExhaustedError {
  return new SyntheticPoolExhaustedError(alias, model, callId, [{
    memberId: '', directAgentAlias: alias, model, eligible: false, reason: 'review pool removed, replaced or disabled',
  }]);
}

/** A direct route keeps its fitted account; a synthetic attempt never proceeds on a replaced member object. */
export function assertPhysicalReviewAgent(s: SyntheticPhysicalSelection, live: Agent | undefined): void {
  if (!live?.config.enabled || live.config.id !== s.physicalAgent.config.id || live.config.type !== s.physicalAgent.config.type
      || (s.synthetic && live !== s.physicalAgent) || !antigravitySupportedModel(live.config, s.physicalModel)) {
    throw new Error(`Physical reviewer ${s.physicalAgentAlias}:${s.physicalModel} is no longer available for this review`);
  }
}

/** Final, synchronous account guard, immediately before the adapter. Other analysis types retain their existing policy. */
export function confirmReviewAgent(s: SyntheticPhysicalSelection, input: string | PrepareAnalysis, options: AnalyzeOptions, direct: LiveReviewRoute['direct']): void {
  if (typeof input !== 'string' || (options.executionType === 'pr-review' && !s.synthetic)) assertPhysicalReviewAgent(s, direct(s.physicalAgentAlias));
}

/** Read the live membership without selecting again, advancing round robin, or spending at a provider. */
async function assertActiveMember(selection: SyntheticPhysicalSelection, poolId: string | undefined, live: LiveReviewRoute) {
  const { virtualAgentAlias, virtualModel, physicalAgentAlias, physicalModel, memberId } = selection;
  const pool = (await live.pools()).find(candidate => candidate.id === poolId && candidate.alias === virtualAgentAlias);
  const model = pool?.models.find(candidate => candidate.id === virtualModel);
  if (!selection.synthetic || !pool?.enabled || !model?.enabled) throw revokedReviewPool(virtualAgentAlias, virtualModel, selection.callId);
  const member = model.members.find(candidate => candidate.id === memberId && candidate.directAgentAlias === physicalAgentAlias && candidate.model === physicalModel);
  if (!member?.enabled) throw new Error(`Physical reviewer ${physicalAgentAlias}:${physicalModel} no longer eligible in this pool`);
}

/** Preserve the hard admission limit without imposing one member's fitted size on later attempts. */
export async function fitAnalysis(selection: SyntheticPhysicalSelection, prepare: PrepareAnalysis, poolId: string | undefined, live: LiveReviewRoute): Promise<AnalysisRequest> {
  await assertActiveMember(selection, poolId, live);
  assertPhysicalReviewAgent(selection, live.direct(selection.physicalAgentAlias));
  const request = await prepare(selection);
  const required = Math.max(selection.requiredTokens, estimateAnalysisTokens(request.prompt, request.options));
  const limit = getModelHardLimit(`${selection.physicalAgentAlias}:${selection.physicalModel}`);
  if (required > limit) throw new Error(`Member context window ${limit} is below fitted request requirement ${required}`);
  selection.requiredTokens = required; // Per-attempt diagnostic, not the next member's minimum.
  await assertActiveMember(selection, poolId, live); // Includes changes made while acquiring a checkout or fitting the diff.
  return request;
}
