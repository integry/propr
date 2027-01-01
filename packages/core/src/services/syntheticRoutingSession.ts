import type { Agent, AgentExecutionResult, AgentTaskOptions, AnalysisResult, AnalyzeOptions } from '../agents/types.js';
import { getModelHardLimit } from '../config/modelLimits.js';
import { estimateAnalysisTokens, type PrepareAnalysis } from './syntheticAnalysisRequest.js';
import { estimateTaskRequiredTokens } from './syntheticTaskTokens.js';
import type { SyntheticRoutingService } from './syntheticRoutingService.js';
import { physicalUsageLimit, safeMemberFailureReason, type MemberUsageLimit } from './syntheticUsageLimit.js';
import { addKnownCost, analysisAttemptCost, isUnspentAnalysisStop, isNonRetryableSyntheticFailure, withAnalysisSpend,
  type BeginSyntheticRoutingOptions, type RestrictedDotInvocation, type SyntheticPhysicalSelection } from './syntheticRoutingTypes.js';

function stopAfterFailure(s: SyntheticPhysicalSelection, error: unknown): boolean {
  return !s.synthetic || s.accountGroup === true || isNonRetryableSyntheticFailure(error);
}
interface MemberFailureIdentity {
  agentId: string;
  directAlias: string;
  model: string;
  provider: Agent['config']['type'];
}

interface MemberFailure {
  reason: string;
  agent: Agent;
  identity?: Readonly<MemberFailureIdentity>;
  usageLimit?: MemberUsageLimit;
}

export class SyntheticRoutingSession {
  private current?: SyntheticPhysicalSelection;
  private currentIdentity?: Readonly<MemberFailureIdentity>;
  private lastFailedSelection?: SyntheticPhysicalSelection;
  private readonly attemptedMemberIds = new Set<string>();
  private readonly attemptFailures = new Map<string, MemberFailure>();
  private executionAttemptCount = 0;
  private readonly successfulPhysicalModels = new Set<string>();
  private readonly physicalAgentEligibility?: (agent: Agent) => boolean;
  private pinnedMemberId?: string;
  private pinnedAccountScope?: string;
  readonly pinnedDirectAlias?: string;
  readonly preflightOnly: boolean;
  taskId?: string;
  private deferOnCapacity: boolean; // Failover after a provider failure waits at admission instead.

  public readonly requestedAgentAlias: string;
  public readonly requestedModel: string;
  public readonly callId: string;
  readonly rejectDotFor?: RestrictedDotInvocation;
  private _requiredTokens: number;

  constructor(
    private readonly service: SyntheticRoutingService,
    options: Required<Pick<BeginSyntheticRoutingOptions, 'requestedAgentAlias' | 'requestedModel' | 'requiredTokens' | 'callId'>>
      & Pick<BeginSyntheticRoutingOptions, 'physicalAgentEligibility' | 'pinnedMemberId' | 'pinnedAccountScope' | 'pinnedDirectAlias' | 'preflightOnly' | 'deferOnCapacity' | 'rejectDotFor' | 'taskId'>,
  ) {
    [this.pinnedMemberId, this.deferOnCapacity] = [options.pinnedMemberId, options.deferOnCapacity ?? false];
    this.pinnedAccountScope = options.pinnedAccountScope;
    this.pinnedDirectAlias = options.pinnedDirectAlias;
    this.preflightOnly = options.preflightOnly === true;
    this.requestedAgentAlias = options.requestedAgentAlias;
    this.requestedModel = options.requestedModel;
    this._requiredTokens = options.requiredTokens;
    this.callId = options.callId;
    this.taskId = options.taskId;
    this.physicalAgentEligibility = options.physicalAgentEligibility;
    this.rejectDotFor = options.rejectDotFor;
  }

  private associateTask(taskId?: string): void {
    if (!taskId || this.taskId === taskId) return;
    if (this.taskId) throw new Error('Routing session cannot be reassigned to another task');
    this.taskId = taskId;
    if (this.current?.accountGroup && this.current.memberId) {
      // Rebind a request that was prepared before its durable task ID was known, without rotating twice.
      this.pinnedMemberId = this.current.memberId;
      this.pinnedAccountScope = this.current.physicalAccountScope;
      this.attemptedMemberIds.delete(this.current.memberId);
      this.current = undefined;
    }
  }

  get requiredTokens(): number { return this._requiredTokens; }

  get attemptedMembers(): ReadonlySet<string> { return this.attemptedMemberIds; }

  /** Only accepted physical invocations count; a preselection or failed member is not an author. */
  get successfulModels(): readonly string[] { return [...this.successfulPhysicalModels]; }

  private rememberSuccess(selection: SyntheticPhysicalSelection, result: { modelUsed?: string; providerModel?: string }): void {
    this.successfulPhysicalModels.add(`${selection.physicalAgentAlias}:${selection.physicalModel}`);
    for (const model of [result.modelUsed, result.providerModel]) {
      if (model?.trim()) this.successfulPhysicalModels.add(model.startsWith(selection.physicalAgentAlias + ':')
        ? model : `${selection.physicalAgentAlias}:${model}`);
    }
  }

  /** Metadata for the current, or most recently failed, physical member of a synthetic call. */
  get routingMetadata(): Record<string, unknown> | undefined { const selection = this.current?.synthetic ? this.current : this.lastFailedSelection; return selection ? this.service.metadataFor(selection) : undefined; }

  isPhysicalAgentEligible(agent: Agent): boolean { return this.physicalAgentEligibility?.(agent) ?? true; }

  /** The pre-selected member to reuse, and whether a saturated agent throws AgentCapacityError; both apply to the first selection only. */
  get pinnedMember(): string | undefined { return this.pinnedMemberId; }
  get pinnedScope(): string | undefined { return this.pinnedAccountScope; }
  get defersOnCapacity(): boolean { return this.deferOnCapacity; }

  assertSubscriptionUsageAvailable(): Promise<void> {
    return this.service.assertSubscriptionUsageAvailable(this);
  }

  async select(preparedPoolId?: string): Promise<SyntheticPhysicalSelection> {
    if (this.current) return this.current;
    try { this.current = await this.service.select(this, preparedPoolId); }
    finally { this.pinnedMemberId = undefined; this.pinnedAccountScope = undefined; this.deferOnCapacity = false; }
    if (this.current.memberId) this.attemptedMemberIds.add(this.current.memberId);
    const config = this.current.physicalAgent.config;
    this.currentIdentity = config?.id && config.type ? Object.freeze({ agentId: config.id, provider: config.type,
      directAlias: this.current.physicalAgentAlias, model: this.current.physicalModel }) : undefined;
    return this.current;
  }

  private failCurrent(failure: unknown, invoked = true): void {
    if (this.current?.memberId) this.attemptFailures.set(this.current.memberId, {
      reason: safeMemberFailureReason(failure), agent: this.current.physicalAgent,
      identity: this.currentIdentity,
      usageLimit: invoked && this.currentIdentity ? physicalUsageLimit(failure, this.currentIdentity.provider) : undefined,
    });
    if (this.current?.synthetic) this.lastFailedSelection = this.current;
    this.current = undefined;
  }

  failureReason(memberId: string): string | undefined {
    return this.attemptFailures.get(memberId)?.reason;
  }

  /** An edited member/login must not inherit the previous physical attempt’s quota refusal. */
  failureUsageLimit(memberId: string, alias: string, model: string, agent: Agent | undefined): MemberUsageLimit | undefined {
    const failed = this.attemptFailures.get(memberId);
    const identity = failed?.identity;
    if (!failed || !identity || !agent?.config.enabled) return undefined;
    return failed.agent === agent && identity.agentId === agent.config.id && identity.directAlias === alias
      && identity.model === model && failed.usageLimit?.provider === agent.config.type ? failed.usageLimit : undefined;
  }

  /** Start a distinct logical call with the same virtual request and constraint. */
  fork(): SyntheticRoutingSession {
    return this.service.begin({
      requestedAgentAlias: this.requestedAgentAlias,
      requestedModel: this.requestedModel,
      taskId: this.taskId,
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

  /** Fixed prompts constrain every member alike. A fitted review prepares a fresh request for each physical attempt. */
  async analyze(input: string | PrepareAnalysis, fixedOptions: AnalyzeOptions = {}): Promise<AnalysisResult> {
    this.associateTask(fixedOptions.taskId);
    if (typeof input === 'string') this.constrain(estimateAnalysisTokens(input, fixedOptions));
    // spentAttempts counts attempts that reached a provider; a capacity wait is not one.
    let providerCostUsd: number | undefined = 0, spentAttempts = 0;
    let preparedPoolId = this.current?.virtualAgentId;
    for (;;) {
      // Exhaustion or a capacity wait after fully priced attempts still reports what they cost.
      const selection = await this.select(typeof input === 'string' ? undefined : preparedPoolId).catch((error: unknown) => { throw withAnalysisSpend(error, spentAttempts, providerCostUsd); });
      let invoked = false;
      try {
        const { prompt, options } = typeof input === 'string' ? { prompt: input, options: fixedOptions } : await this.service.fitReview(selection, input, preparedPoolId ??= selection.virtualAgentId);
        this.service.confirmReviewAgent(selection, input, options);
        if (selection.accountGroup) await this.service.confirmAccountGroupSelection(selection);
        this.executionAttemptCount += 1;
        invoked = true;
        const result = await selection.physicalAgent.analyze(prompt, {
          ...options,
          model: selection.physicalModel,
          metadata: selection.synthetic ? { ...options.metadata, syntheticRouting: this.service.metadataFor(selection) } : options.metadata,
        });
        // The caller's total covers all physical attempts in this invocation.
        const cost = analysisAttemptCost(result);
        spentAttempts += cost.spent ? 1 : 0;
        providerCostUsd = addKnownCost(providerCostUsd, cost.providerCostUsd);
        if (result.success) this.rememberSuccess(selection, result);
        if (result.success || stopAfterFailure(selection, result)) return result.providerCostUsd === providerCostUsd ? result : { ...result, providerCostUsd };
        this.failCurrent(result);
      } catch (error) {
        if (isUnspentAnalysisStop(error, invoked)) throw withAnalysisSpend(error, spentAttempts, providerCostUsd);
        if (stopAfterFailure(selection, error)) throw error;
        if (invoked) { spentAttempts += 1; providerCostUsd = undefined; }
        this.failCurrent(error, invoked);
      }
    }
  }

  /** prepareWorkspace is awaited before every physical invocation, including failover. */
  async executeTask(options: AgentTaskOptions, prepareWorkspace?: () => Promise<string>): Promise<AgentExecutionResult> {
    this.associateTask(options.taskId);
    this.constrain(estimateTaskRequiredTokens(options));
    for (;;) {
      const selection = await this.select();
      this.executionAttemptCount += 1;
      // Preparation failures belong to the caller, not to a physical agent.
      // Do not retry them or invoke an agent with an earlier attempt's workspace.
      const worktreePath = prepareWorkspace ? await prepareWorkspace() : options.worktreePath;
      const attemptHistoryId = await this.service.recordAttempt(selection, options.taskId);
      if (selection.accountGroup) await this.service.confirmAccountGroupSelection(selection);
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
        if (result.success) { this.rememberSuccess(selection, result); return result; }
        if (stopAfterFailure(selection, result)) return result;
        this.failCurrent(result);
      } catch (error) {
        if (stopAfterFailure(selection, error)) throw error;
        this.failCurrent(error);
      }
    }
  }
}
