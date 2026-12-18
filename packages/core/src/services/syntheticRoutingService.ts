import { antigravitySupportedModel } from '../agents/impl/antigravityModelIds.js';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { syntheticModelMayRouteToDot, type SyntheticAgentConfig, type SyntheticModelConfig, type SyntheticModelMember } from '@propr/shared';
import { db } from '../db/connection.js';
import { getModelHardLimit } from '../config/modelLimits.js';
import { loadSyntheticAgents } from '../config/configManager.js';
import type { Agent, AgentExecutionResult, AgentTaskOptions, AnalysisResult, AnalyzeOptions } from '../agents/types.js';
import logger from '../utils/logger.js';
import { estimateTokens } from '../utils/tokenCalculation.js';
import { SyntheticPoolExhaustedError, UnsupportedDotInvocationError, type RestrictedDotInvocation, addKnownCost, analysisAttemptCost, isCapacityWaitFailure, isNonRetryableSyntheticFailure, withAnalysisSpend, type BeginSyntheticRoutingOptions, type SubscriptionTelemetryState, type SyntheticMemberDiagnostic, type SyntheticPhysicalSelection, type SyntheticRoutingServiceOptions, type SyntheticUsageSnapshotProvider, type SyntheticUsageWait } from './syntheticRoutingTypes.js';
import { inspectSubscriptionLimits, assertSubscriptionTelemetryReady } from './syntheticSubscriptionReadiness.js';
import { AliasSpecificAgentTankSnapshotProvider } from './syntheticUsageSnapshotProvider.js';
import { AgentCapacityError, agentAliasHasCapacity } from '../agents/agentCapacity.js';
import { chooseMemberWithCapacity, type CapacityCandidate } from './syntheticCapacitySelection.js';

export * from './syntheticRoutingTypes.js';
export { AliasSpecificAgentTankSnapshotProvider } from './syntheticUsageSnapshotProvider.js';
export { inspectSyntheticUsage } from './syntheticUsageHeadroom.js';

const DEFAULT_OUTPUT_RESERVE_TOKENS = 16_000;

/**
 * Estimate every caller-provided field that can become part of an implementation
 * model's input. Keep this calculation call-scoped so an early selection and all
 * subsequent failover attempts use the same context constraint.
 */
export function estimateTaskRequiredTokens(options: AgentTaskOptions): number {
  const inputParts = [options.prompt];
  if (options.systemPrompt) inputParts.push(options.systemPrompt);
  if (options.retryReason) inputParts.push(options.retryReason);
  if (options.tools) inputParts.push(options.tools);

  // A missing custom prompt makes the physical adapters generate one from the
  // task metadata. Account for the token-bearing values used by that path.
  if (!options.prompt) {
    inputParts.push(
      options.issueRef.repoOwner,
      options.issueRef.repoName,
      String(options.issueRef.number),
      options.branchName || '',
      options.model || '',
      options.issueDetails ? JSON.stringify(options.issueDetails) || '' : '',
    );
  }

  return estimateTokens(inputParts.join('\n')) + DEFAULT_OUTPUT_RESERVE_TOKENS;
}

interface EligibleMember extends CapacityCandidate {
  member: SyntheticModelMember;
  agent: Agent;
  headroom: number;
}

function resultFailure(result: AnalysisResult | AgentExecutionResult): Error {
  const error = new Error(result.error || 'Physical agent execution failed');
  const resultError = result as typeof result & { errorName?: string; errorCode?: string };
  if (resultError.errorName) error.name = resultError.errorName;
  if (resultError.errorCode) (error as Error & { code?: string }).code = resultError.errorCode;
  return error;
}

export class SyntheticRoutingSession {
  private current?: SyntheticPhysicalSelection;
  private lastFailedSelection?: SyntheticPhysicalSelection;
  private readonly attemptedMemberIds = new Set<string>();
  private readonly attemptFailures = new Map<string, string>();
  private executionAttemptCount = 0;
  private readonly physicalAgentEligibility?: (agent: Agent) => boolean;
  private pinnedMemberId?: string;
  private deferOnCapacity: boolean; // Failover after a provider failure waits at admission instead.

  public readonly requestedAgentAlias: string;
  public readonly requestedModel: string;
  public readonly callId: string;
  readonly rejectDotFor?: RestrictedDotInvocation;
  private _requiredTokens: number;

  constructor(
    private readonly service: SyntheticRoutingService,
    options: Required<Pick<BeginSyntheticRoutingOptions, 'requestedAgentAlias' | 'requestedModel' | 'requiredTokens' | 'callId'>>
      & Pick<BeginSyntheticRoutingOptions, 'physicalAgentEligibility' | 'pinnedMemberId' | 'deferOnCapacity' | 'rejectDotFor'>,
  ) {
    [this.pinnedMemberId, this.deferOnCapacity] = [options.pinnedMemberId, options.deferOnCapacity ?? false];
    this.requestedAgentAlias = options.requestedAgentAlias;
    this.requestedModel = options.requestedModel;
    this._requiredTokens = options.requiredTokens;
    this.callId = options.callId;
    this.physicalAgentEligibility = options.physicalAgentEligibility;
    this.rejectDotFor = options.rejectDotFor;
  }

  get requiredTokens(): number {
    return this._requiredTokens;
  }

  get attemptedMembers(): ReadonlySet<string> {
    return this.attemptedMemberIds;
  }

  /** Metadata for the current, or most recently failed, physical member of a synthetic call. */
  get routingMetadata(): Record<string, unknown> | undefined { const selection = this.current?.synthetic ? this.current : this.lastFailedSelection; return selection ? this.service.metadataFor(selection) : undefined; }

  isPhysicalAgentEligible(agent: Agent): boolean { return this.physicalAgentEligibility?.(agent) ?? true; }

  /** The pre-selected member to reuse, and whether a saturated agent throws AgentCapacityError; both apply to the first selection only. */
  get pinnedMember(): string | undefined { return this.pinnedMemberId; }
  get defersOnCapacity(): boolean { return this.deferOnCapacity; }

  assertSubscriptionUsageAvailable(): Promise<void> {
    return this.service.assertSubscriptionUsageAvailable(this);
  }

  async select(): Promise<SyntheticPhysicalSelection> {
    if (this.current) return this.current;
    try { this.current = await this.service.select(this); }
    finally { this.pinnedMemberId = undefined; this.deferOnCapacity = false; }
    if (this.current.memberId) this.attemptedMemberIds.add(this.current.memberId);
    return this.current;
  }

  private failCurrent(reason: string): void {
    if (this.current?.memberId) this.attemptFailures.set(this.current.memberId, reason);
    if (this.current?.synthetic) this.lastFailedSelection = this.current;
    this.current = undefined;
  }

  failureReason(memberId: string): string | undefined {
    return this.attemptFailures.get(memberId);
  }

  /** Start a distinct logical call with the same virtual request and constraint. */
  fork(): SyntheticRoutingSession {
    return this.service.begin({
      requestedAgentAlias: this.requestedAgentAlias,
      requestedModel: this.requestedModel,
      requiredTokens: this.requiredTokens,
      physicalAgentEligibility: this.physicalAgentEligibility,
      rejectDotFor: this.rejectDotFor,
    });
  }

  /**
   * Finalize the prompt requirement after early model selection but before the
   * first physical invocation. Retries then reuse this exact constraint.
   */
  constrain(requiredTokens: number): void {
    if (this.executionAttemptCount > 0) return;
    this._requiredTokens = Math.max(this._requiredTokens, requiredTokens);
    if (!this.current?.memberId) return;
    const hardLimit = getModelHardLimit(`${this.current.physicalAgentAlias}:${this.current.physicalModel}`);
    if (hardLimit >= this._requiredTokens) return;
    // The member was pinned, not attempted. Let normal selection reconsider it
    // with the now-known prompt requirement and do not report it as failed.
    this.attemptedMemberIds.delete(this.current.memberId);
    this.current = undefined;
  }

  async analyze(prompt: string, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
    this.constrain(estimateTokens(`${prompt}${options.context || ''}`) + DEFAULT_OUTPUT_RESERVE_TOKENS);
    // spentAttempts counts attempts that reached a provider; a capacity wait is not one.
    let providerCostUsd: number | undefined = 0, spentAttempts = 0;
    for (;;) {
      // Exhaustion or a capacity wait after fully priced attempts still reports what they cost.
      const selection = await this.select().catch((error: unknown) => { throw withAnalysisSpend(error, spentAttempts, providerCostUsd); });
      this.executionAttemptCount += 1;
      try {
        const result = await selection.physicalAgent.analyze(prompt, {
          ...options,
          model: selection.physicalModel,
          metadata: selection.synthetic ? { ...options.metadata, syntheticRouting: this.service.metadataFor(selection) } : options.metadata,
        });
        // The caller's total covers all physical attempts in this invocation.
        const cost = analysisAttemptCost(result);
        spentAttempts += cost.spent ? 1 : 0;
        providerCostUsd = addKnownCost(providerCostUsd, cost.providerCostUsd);
        if (result.success || isNonRetryableSyntheticFailure(result) || !selection.synthetic) return result.providerCostUsd === providerCostUsd ? result : { ...result, providerCostUsd };
        this.failCurrent(resultFailure(result).message);
      } catch (error) {
        if (isCapacityWaitFailure(error)) throw withAnalysisSpend(error, spentAttempts, providerCostUsd);
        if (isNonRetryableSyntheticFailure(error) || !selection.synthetic) throw error;
        spentAttempts += 1;
        providerCostUsd = undefined;
        this.failCurrent((error as Error).message);
      }
    }
  }

  /** prepareWorkspace is awaited before every physical invocation, including failover. */
  async executeTask(options: AgentTaskOptions, prepareWorkspace?: () => Promise<string>): Promise<AgentExecutionResult> {
    this.constrain(estimateTaskRequiredTokens(options));
    for (;;) {
      const selection = await this.select();
      this.executionAttemptCount += 1;
      // Preparation failures belong to the caller, not to a physical agent.
      // Do not retry them or invoke an agent with an earlier attempt's workspace.
      const worktreePath = prepareWorkspace ? await prepareWorkspace() : options.worktreePath;
      const attemptHistoryId = await this.service.recordAttempt(selection, options.taskId);
      try {
        const result = await selection.physicalAgent.executeTask({
          ...options,
          worktreePath,
          model: selection.physicalModel,
          isRetry: selection.attemptNumber > 1 || options.isRetry,
          retryReason: selection.attemptNumber > 1
            ? this.failureReason([...this.attemptedMemberIds][this.attemptedMemberIds.size - 2] || '') || options.retryReason
            : options.retryReason,
          metadata: selection.synthetic ? { ...options.metadata, syntheticRouting: this.service.metadataFor(selection) } : options.metadata,
          onContainerId: async (containerId, containerName) => {
            await this.service.recordAttemptContainer(attemptHistoryId, selection, containerId, containerName);
            await options.onContainerId?.(containerId, containerName);
          },
        });
        if (result.success) return result;
        const failure = resultFailure(result);
        if (isNonRetryableSyntheticFailure(result) || !selection.synthetic) return result;
        this.failCurrent(failure.message);
      } catch (error) {
        if (isNonRetryableSyntheticFailure(error) || !selection.synthetic) throw error;
        this.failCurrent((error as Error).message);
      }
    }
  }
}

export class SyntheticRoutingService {
  private readonly database: Knex;
  private readonly loadConfigs: () => Promise<SyntheticAgentConfig[]>;
  private readonly getDirectAgent: (alias: string) => Agent | undefined;
  private readonly usageProvider: SyntheticUsageSnapshotProvider;
  private readonly aliasCapacity: (directAgentAlias: string) => Promise<boolean>;

  constructor(options: SyntheticRoutingServiceOptions) {
    this.aliasCapacity = options.aliasCapacity ?? (alias => agentAliasHasCapacity(alias));
    this.database = options.database ?? db;
    this.loadConfigs = options.loadSyntheticConfigs ?? loadSyntheticAgents;
    this.getDirectAgent = options.getDirectAgent;
    this.usageProvider = options.usageSnapshotProvider ?? new AliasSpecificAgentTankSnapshotProvider(options.now);
  }

  begin(options: BeginSyntheticRoutingOptions): SyntheticRoutingSession {
    const requiredTokens = options.requiredTokens
      ?? Math.max(0, options.promptTokens ?? 0) + (options.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS);
    return new SyntheticRoutingSession(this, {
      requestedAgentAlias: options.requestedAgentAlias,
      requestedModel: options.requestedModel || '',
      requiredTokens,
      callId: options.callId || randomUUID(),
      physicalAgentEligibility: options.physicalAgentEligibility,
      rejectDotFor: options.rejectDotFor,
      pinnedMemberId: options.pinnedMemberId,
      deferOnCapacity: options.deferOnCapacity,
    });
  }

  private async loadSyntheticModel(alias: string, requestedModel: string, callId: string): Promise<{
    agent: SyntheticAgentConfig;
    model: SyntheticModelConfig;
  } | null> {
    const agent = (await this.loadConfigs()).find(item => item.alias === alias);
    if (!agent) return null;
    const modelId = requestedModel || agent.defaultModel;
    const model = agent.models.find(item => item.id === modelId);
    if (!model) {
      throw new SyntheticPoolExhaustedError(alias, modelId, callId, [{
        memberId: '', directAgentAlias: alias, model: modelId, eligible: false, reason: 'virtual model is not configured',
      }]);
    }
    return { agent, model };
  }

  private assertDotPolicy(alias: string, route: { agent: SyntheticAgentConfig; model: SyntheticModelConfig } | null, invocation?: RestrictedDotInvocation): void {
    if (!invocation) return;
    const usesDot = route
      ? syntheticModelMayRouteToDot(route.agent, route.model.id, memberAlias => this.getDirectAgent(memberAlias)?.config)
      : this.getDirectAgent(alias)?.config.type === 'dot';
    if (usesDot) throw new UnsupportedDotInvocationError(invocation);
  }

  /** Side-effect-free admission: use the same config source and member resolution as live selection. */
  async assertDotInvocationSupported(alias: string, requestedModel: string | undefined, invocation: RestrictedDotInvocation): Promise<void> {
    const route = await this.loadSyntheticModel(alias, requestedModel ?? '', randomUUID());
    this.assertDotPolicy(alias, route, invocation);
  }

  private async inspectMember(
    member: SyntheticModelMember,
    session: SyntheticRoutingSession,
    usageWait: SyntheticUsageWait,
  ): Promise<{ diagnostic: SyntheticMemberDiagnostic; eligible?: EligibleMember }> {
    const reject = (reason: string, telemetryState?: SubscriptionTelemetryState) => ({
      diagnostic: { memberId: member.id, directAgentAlias: member.directAgentAlias, model: member.model, eligible: false, reason,
        ...(telemetryState ? { telemetryState } : {}) },
    });
    if (!member.enabled) return reject('disabled');
    if (session.attemptedMembers.has(member.id)) return reject(session.failureReason(member.id) ? `attempt failed: ${session.failureReason(member.id)}` : 'already attempted');
    const agent = this.getDirectAgent(member.directAgentAlias);
    if (!agent || !agent.config.enabled) return reject('direct agent unavailable or disabled');
    if (!session.isPhysicalAgentEligible(agent)) return reject('physical agent is ineligible for this routing session');
    if (!antigravitySupportedModel(agent.config, member.model)) return reject('model is not supported by the direct agent');
    if (session.rejectDotFor && agent.config.type === 'dot') throw new UnsupportedDotInvocationError(session.rejectDotFor);
    const hardLimit = getModelHardLimit(`${member.directAgentAlias}:${member.model}`);
    if (session.requiredTokens > hardLimit) return reject(`context window ${hardLimit} is below required ${session.requiredTokens} tokens`);

    const usage = await inspectSubscriptionLimits(member, this.usageProvider, usageWait);
    if ('refusal' in usage) return reject(usage.refusal, usage.state);
    return {
      diagnostic: { memberId: member.id, directAgentAlias: member.directAgentAlias, model: member.model, eligible: true, reason: 'eligible' },
      eligible: { member, agent, headroom: usage.headroom },
    };
  }

  async assertSubscriptionUsageAvailable(session: SyntheticRoutingSession): Promise<void> {
    const synthetic = await this.loadSyntheticModel(session.requestedAgentAlias, session.requestedModel, session.callId);
    this.assertDotPolicy(session.requestedAgentAlias, synthetic, session.rejectDotFor);
    if (!synthetic?.agent.enabled || !synthetic.model.enabled || !synthetic.model.members.some(member => member.enabled && member.usageLimits)) return;
    assertSubscriptionTelemetryReady(await Promise.all(synthetic.model.members.map(async member => (await this.inspectMember(member, session, 'brief')).diagnostic)));
  }

  private async nextCursor(key: string): Promise<number> {
    return this.database.transaction(async trx => {
      await trx('synthetic_routing_cursors').insert({ synthetic_model_key: key, cursor: 0 })
        .onConflict('synthetic_model_key').ignore();
      const row = await trx('synthetic_routing_cursors').where({ synthetic_model_key: key }).first<{ cursor: number | string }>();
      const cursor = Number(row?.cursor ?? 0);
      await trx('synthetic_routing_cursors').where({ synthetic_model_key: key }).update({ cursor: cursor + 1, updated_at: trx.fn.now() });
      return cursor;
    });
  }

  async select(session: SyntheticRoutingSession): Promise<SyntheticPhysicalSelection> {
    const synthetic = await this.loadSyntheticModel(session.requestedAgentAlias, session.requestedModel, session.callId);
    // Check the exact live snapshot used here, before telemetry, capacity, history, or fallback.
    this.assertDotPolicy(session.requestedAgentAlias, synthetic, session.rejectDotFor);
    if (!synthetic) {
      const agent = this.getDirectAgent(session.requestedAgentAlias);
      if (!agent) throw new Error(`Agent not found: ${session.requestedAgentAlias}`);
      if (session.rejectDotFor && agent.config.type === 'dot') throw new UnsupportedDotInvocationError(session.rejectDotFor);
      if (!session.isPhysicalAgentEligible(agent)) {
        throw new Error(`Physical agent '${session.requestedAgentAlias}' is ineligible for this routing session`);
      }
      const physicalModel = session.requestedModel || agent.config.defaultModel;
      if (!physicalModel) throw new Error(`No model configured for direct agent '${session.requestedAgentAlias}'`);
      if (session.defersOnCapacity && !await this.aliasCapacity(agent.config.alias)) throw new AgentCapacityError([agent.config.alias]);
      return {
        virtualAgentAlias: session.requestedAgentAlias, virtualModel: physicalModel,
        physicalAgent: agent, physicalAgentAlias: agent.config.alias, physicalModel,
        callId: session.callId, attemptNumber: 1, selectionReason: 'direct agent request',
        requiredTokens: session.requiredTokens, diagnostics: [], synthetic: false,
      };
    }

    if (!synthetic.agent.enabled || !synthetic.model.enabled) {
      throw new SyntheticPoolExhaustedError(synthetic.agent.alias, synthetic.model.id, session.callId, [{
        memberId: '', directAgentAlias: synthetic.agent.alias, model: synthetic.model.id,
        eligible: false, reason: !synthetic.agent.enabled ? 'synthetic agent disabled' : 'synthetic model disabled',
      }]);
    }

    // Unlike queue preflight, selection and mid-call failover cannot defer the job.
    const inspected = await Promise.all(synthetic.model.members.map(member => this.inspectMember(member, session, 'probe')));
    const diagnostics = inspected.map(item => item.diagnostic);
    const eligible = inspected.flatMap(item => item.eligible ? [item.eligible] : []);
    if (eligible.length === 0) {
      throw new SyntheticPoolExhaustedError(synthetic.agent.alias, synthetic.model.id, session.callId, diagnostics);
    }

    const highestPriority = Math.max(...eligible.map(item => item.member.priority));
    const tier = eligible.filter(item => item.member.priority === highestPriority);
    const { chosen, selectionReason } = await chooseMemberWithCapacity({
      pinnedMemberId: session.pinnedMember, defersOnCapacity: session.defersOnCapacity, strategy: synthetic.model.strategy,
      eligible, tier, highestPriority, aliasCapacity: this.aliasCapacity,
      nextCursor: () => this.nextCursor(`${synthetic.agent.id}:${synthetic.model.id}`),
    });

    return {
      virtualAgentAlias: synthetic.agent.alias,
      virtualModel: synthetic.model.id,
      physicalAgent: chosen.agent,
      physicalAgentAlias: chosen.member.directAgentAlias,
      physicalModel: chosen.member.model,
      memberId: chosen.member.id,
      callId: session.callId,
      attemptNumber: session.attemptedMembers.size + 1,
      selectionReason,
      requiredTokens: session.requiredTokens,
      diagnostics,
      synthetic: true,
    };
  }

  /**
   * Probe pool availability without consuming the persisted round-robin cursor.
   * Members are checked in priority order so health probes reflect the same
   * failover tiers as workload routing, while remaining side-effect free.
   */
  async healthCheck(
    session: SyntheticRoutingSession,
    probe: (agent: Agent) => Promise<boolean> = agent => agent.healthCheck(),
  ): Promise<boolean> {
    const synthetic = await this.loadSyntheticModel(session.requestedAgentAlias, session.requestedModel, session.callId);
    if (!synthetic) {
      const agent = this.getDirectAgent(session.requestedAgentAlias);
      if (!agent?.config.enabled || !session.isPhysicalAgentEligible(agent)) return false;
      try {
        return await probe(agent);
      } catch {
        return false;
      }
    }

    if (!synthetic.agent.enabled || !synthetic.model.enabled) return false;

    const inspected = await Promise.all(synthetic.model.members.map(member => this.inspectMember(member, session, 'brief')));
    const eligible = inspected.flatMap(item => item.eligible ? [item.eligible] : []);
    const candidates = [...eligible].sort((a, b) => {
      const priority = b.member.priority - a.member.priority;
      if (priority !== 0) return priority;
      if (synthetic.model.strategy === 'usage_based') {
        const headroom = b.headroom - a.headroom;
        if (headroom !== 0) return headroom;
      }
      return a.member.id.localeCompare(b.member.id);
    });

    for (const candidate of candidates) {
      try {
        if (await probe(candidate.agent)) return true;
      } catch {
        // A failed probe makes only this member unavailable; keep checking the
        // remaining members and lower-priority failover tiers.
      }
    }
    return false;
  }

  metadataFor(selection: SyntheticPhysicalSelection): Record<string, unknown> {
    return {
      virtualAgentAlias: selection.virtualAgentAlias,
      virtualModel: selection.virtualModel,
      physicalAgentAlias: selection.physicalAgentAlias,
      physicalModel: selection.physicalModel,
      memberId: selection.memberId,
      callId: selection.callId,
      attemptNumber: selection.attemptNumber,
      selectionReason: selection.selectionReason,
      requiredTokens: selection.requiredTokens,
    };
  }

  async recordAttempt(selection: SyntheticPhysicalSelection, taskId?: string): Promise<number | null> {
    if (!selection.synthetic || !taskId) return null;
    try {
      const task = await this.database('tasks').where({ task_id: taskId }).first('task_id');
      if (!task) return null;
      const [inserted] = await this.database('task_history').insert({
        task_id: taskId,
        state: 'claude_execution',
        timestamp: new Date().toISOString(),
        reason: `Synthetic routing attempt ${selection.attemptNumber}`,
        metadata: JSON.stringify({ syntheticRouting: this.metadataFor(selection) }),
      }).returning('history_id');
      return typeof inserted === 'object'
        ? Number((inserted as { history_id: number }).history_id)
        : Number(inserted);
    } catch (error) {
      logger.warn({ taskId, callId: selection.callId, error: (error as Error).message }, 'Could not persist synthetic routing attempt history');
      return null;
    }
  }

  async recordAttemptContainer(
    historyId: number | null,
    selection: SyntheticPhysicalSelection,
    containerId: string,
    containerName: string,
  ): Promise<void> {
    if (!historyId || !selection.synthetic) return;
    try {
      await this.database('task_history').where({ history_id: historyId }).update({
        metadata: JSON.stringify({
          syntheticRouting: this.metadataFor(selection),
          containerId,
          containerName,
        }),
      });
    } catch (error) {
      logger.warn({ historyId, callId: selection.callId, error: (error as Error).message }, 'Could not attach container identity to synthetic routing attempt');
    }
  }
}
