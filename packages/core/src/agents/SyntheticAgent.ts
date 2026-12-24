import { isProviderAccountRoute } from '../config/providerAccountGroups.js';
import type { SyntheticAgentConfig } from '@propr/shared';
import type { Agent, AgentConfig, AgentExecutionResult, AgentTaskOptions, AnalysisResult, AnalyzeOptions } from './types.js';
import {
  estimateTaskRequiredTokens,
  type RestrictedDotInvocation,
  type SyntheticRoutingService,
  type SyntheticRoutingSession,
} from '../services/syntheticRoutingService.js';
import { estimateTokens } from '../utils/tokenCalculation.js';
import { takeAgentCapacityRoutePin } from './agentCapacity.js';

/** Agent facade that keeps the requested virtual identity while routing calls centrally. */
export class SyntheticAgent implements Agent {
  readonly config: AgentConfig;
  readonly goalCapable = false;

  constructor(
    readonly syntheticConfig: SyntheticAgentConfig,
    private readonly routing: SyntheticRoutingService,
  ) {
    this.config = {
      id: syntheticConfig.id,
      // Existing consumers use this only for capability checks. The actual type
      // and credentials always come from the selected physical member.
      type: isProviderAccountRoute(syntheticConfig) ? syntheticConfig.providerAccountType : 'claude',
      alias: syntheticConfig.alias,
      enabled: syntheticConfig.enabled,
      dockerImage: '',
      configPath: '',
      supportedModels: syntheticConfig.models.filter(model => model.enabled).map(model => model.id),
      defaultModel: syntheticConfig.defaultModel,
    };
  }

  analyze(prompt: string, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
    const session = this.routing.begin({
      requestedAgentAlias: this.config.alias,
      requestedModel: options.model || this.config.defaultModel,
      taskId: options.taskId,
      promptTokens: estimateTokens(`${prompt}${options.context || ''}`),
    });
    return session.analyze(prompt, options);
  }

  executeTask(options: AgentTaskOptions, rejectDotFor?: RestrictedDotInvocation): Promise<AgentExecutionResult> {
    const requestedModel = options.model || this.config.defaultModel;
    const pin = takeAgentCapacityRoutePin(this.config.alias, options.model) ?? takeAgentCapacityRoutePin(this.config.alias, requestedModel);
    const session = this.routing.begin({
      requestedAgentAlias: this.config.alias,
      requestedModel,
      requiredTokens: estimateTaskRequiredTokens(options),
      taskId: options.taskId,
      rejectDotFor,
      // The member the job's capacity pre-check chose (and charged), if any.
      pinnedMemberId: pin?.memberId, pinnedAccountScope: pin?.accountScope,
    });
    return session.executeTask(options);
  }

  assertDotInvocationSupported(model: string | undefined, invocation: RestrictedDotInvocation): Promise<void> {
    return this.routing.assertDotInvocationSupported(this.config.alias, model || this.config.defaultModel, invocation);
  }

  /** Begin a routed call for consumers that suppress the facade's own LLM log. */
  beginRoutingSession(requestedModel?: string, rejectDotFor?: RestrictedDotInvocation): SyntheticRoutingSession {
    return this.routing.begin({
      requestedAgentAlias: this.config.alias,
      requestedModel: requestedModel || this.config.defaultModel,
      rejectDotFor,
    });
  }

  async healthCheck(): Promise<boolean> {
    try {
      const session = this.routing.begin({
        requestedAgentAlias: this.config.alias,
        requestedModel: this.config.defaultModel,
        requiredTokens: 0,
      });
      return await this.routing.healthCheck(session);
    } catch {
      return false;
    }
  }
}
