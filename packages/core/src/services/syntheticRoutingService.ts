import { SyntheticRoutingSession } from './syntheticRoutingSession.js';
import { antigravitySupportedModel } from '../agents/impl/antigravityModelIds.js';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { syntheticModelMayRouteToDot, type SyntheticAgentConfig, type SyntheticModelConfig, type SyntheticModelMember } from '@propr/shared';
import { db } from '../db/connection.js';
import { getModelHardLimit } from '../config/modelLimits.js';
import { accountGroupMemberId, isProviderAccountRoute, loadRoutableAgents } from '../config/providerAccountGroups.js';
import type { Agent, AnalyzeOptions } from '../agents/types.js';
import logger from '../utils/logger.js';
import { confirmReviewAgent, fitAnalysis, revokedReviewPool, type PrepareAnalysis } from './syntheticAnalysisRequest.js';
import { DEFAULT_OUTPUT_RESERVE_TOKENS } from './syntheticTaskTokens.js';
import { SyntheticPoolExhaustedError, UnsupportedDotInvocationError, type RestrictedDotInvocation, type BeginSyntheticRoutingOptions, type SubscriptionTelemetryState, type SyntheticMemberDiagnostic, type SyntheticPhysicalSelection, type SyntheticRoutingServiceOptions, type SyntheticUsageSnapshotProvider, type SyntheticUsageWait } from './syntheticRoutingTypes.js';
import type { MemberUsageLimit } from './syntheticUsageLimit.js';
import { inspectSubscriptionLimits, assertSubscriptionTelemetryReady } from './syntheticSubscriptionReadiness.js';
import { AliasSpecificAgentTankSnapshotProvider } from './syntheticUsageSnapshotProvider.js';
import { AgentCapacityError, agentAliasHasCapacity } from '../agents/agentCapacity.js';
import { advanceRoutingCursor, pickProviderAccount, providerAccountBindingKey, savedAccountBinding } from './providerAccountTaskBindings.js';
import { inspectProviderAccountUsage } from './providerAccountQuota.js';
import { accountModelCompatible, providerAccountReady } from './providerAccountReadiness.js';
import { chooseMemberWithCapacity, type CapacityCandidate } from './syntheticCapacitySelection.js';

export * from './syntheticRoutingTypes.js';
export { AliasSpecificAgentTankSnapshotProvider } from './syntheticUsageSnapshotProvider.js';
export { inspectSyntheticUsage } from './syntheticUsageHeadroom.js';
export { estimateTaskRequiredTokens } from './syntheticTaskTokens.js';

interface EligibleMember extends CapacityCandidate {
  member: SyntheticModelMember;
  agent: Agent;
  accountScope?: string;
  accountKey?: string;
}

function matchesAccountMember(agent: Agent, model: string, memberId: string, type: string): boolean {
  return agent.config.type === type && agent.config.supportedModels.includes(model) && accountGroupMemberId(agent.config, model) === memberId;
}

export { SyntheticRoutingSession } from './syntheticRoutingSession.js';

export class SyntheticRoutingService {
  private readonly database: Knex;
  private readonly loadConfigs: () => Promise<SyntheticAgentConfig[]>;
  private readonly getDirectAgent: (alias: string) => Agent | undefined;
  private readonly usageProvider: SyntheticUsageSnapshotProvider;
  private readonly accountCredentialContext: NonNullable<SyntheticRoutingServiceOptions['accountCredentialContext']>;
  private readonly accountReady: (agent: Agent) => Promise<boolean>;
  private readonly aliasCapacity: (directAgentAlias: string) => Promise<boolean>;

  constructor(options: SyntheticRoutingServiceOptions) {
    this.accountCredentialContext = options.accountCredentialContext ?? (async (...args) => (await import('./providerAccountCredentialContext.js')).providerAccountCredentialContext(...args));
    this.accountReady = options.accountReady ?? providerAccountReady;
    this.aliasCapacity = options.aliasCapacity ?? (alias => agentAliasHasCapacity(alias));
    this.database = options.database ?? db;
    this.loadConfigs = options.loadSyntheticConfigs ?? loadRoutableAgents;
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
      taskId: options.taskId,
      physicalAgentEligibility: options.physicalAgentEligibility,
      rejectDotFor: options.rejectDotFor,
      pinnedMemberId: options.pinnedMemberId,
      pinnedAccountScope: options.pinnedAccountScope,
      pinnedDirectAlias: options.pinnedDirectAlias,
      preflightOnly: options.preflightOnly,
      deferOnCapacity: options.deferOnCapacity,
    });
  }

  private async currentAccountMember(s: SyntheticPhysicalSelection): Promise<SyntheticModelMember> {
    const current = await this.loadSyntheticModel(s.virtualAgentAlias, s.virtualModel, s.callId);
    const direct = this.getDirectAgent(s.physicalAgentAlias);
    const member = current?.model.members.find(item => item.enabled && item.id === s.memberId);
    if (!member || !current || !isProviderAccountRoute(current.agent)
      || direct !== s.physicalAgent || !direct.config.enabled || !direct.config.supportedModels.includes(s.physicalModel)
      || accountGroupMemberId(direct.config, s.physicalModel) !== member.id) {
      throw new Error('Selected provider account or model is no longer available; start a new run.');
    }
    return member;
  }

  async confirmAccountGroupSelection(s: SyntheticPhysicalSelection): Promise<void> {
    if (!await this.accountReady(s.physicalAgent)) throw new Error('Selected provider account no longer has confirmed quota or runner availability.');
    if (!await accountModelCompatible(s.physicalAgent, s.physicalModel)) throw new Error('Selected model requires a newer CLI on the selected account.');
    const member = await this.currentAccountMember(s);
    // Inspect the current login *after* potentially slow runner probes, immediately before dispatch.
    const usage = await inspectProviderAccountUsage(member, s.physicalAgent, { provider: this.usageProvider, readContext: this.accountCredentialContext, wait: 'probe' });
    if ('refusal' in usage || usage.accountScope !== s.physicalAccountScope || this.getDirectAgent(s.physicalAgentAlias) !== s.physicalAgent) {
      throw new Error('Selected provider account no longer has confirmed quota or runner availability.');
    }
    // A group can also be disabled while the final usage query is awaiting its source.
    await this.currentAccountMember(s);
  }

  confirmReviewAgent(s: SyntheticPhysicalSelection, input: string | PrepareAnalysis, options: AnalyzeOptions): void { confirmReviewAgent(s, input, options, this.getDirectAgent); }

  fitReview(selection: SyntheticPhysicalSelection, prepare: PrepareAnalysis, poolId?: string) {
    return fitAnalysis(selection, prepare, poolId, { pools: this.loadConfigs, direct: this.getDirectAgent });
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
    groupType?: string,
  ): Promise<{ diagnostic: SyntheticMemberDiagnostic; eligible?: EligibleMember; exhaustedAccountKey?: string }> {
    const reject = (reason: string, telemetryState?: SubscriptionTelemetryState, usageLimit?: MemberUsageLimit, disabled?: true) => ({
      diagnostic: { memberId: member.id, directAgentAlias: member.directAgentAlias, model: member.model, eligible: false, reason,
        ...(telemetryState ? { telemetryState } : {}), ...(usageLimit ? { usageLimit } : {}), ...(disabled ? { disabled } : {}) },
    });
    if (!member.enabled) return reject('disabled', undefined, undefined, true);
    const agent = this.getDirectAgent(member.directAgentAlias);
    if (session.attemptedMembers.has(member.id)) return reject(session.failureReason(member.id) ? `attempt failed: ${session.failureReason(member.id)}` : 'already attempted', undefined, this.attemptedMemberUsageLimit(member, session, agent));
    if (!agent || !agent.config.enabled) return reject('direct agent unavailable or disabled');
    if (groupType && !matchesAccountMember(agent, member.model, member.id, groupType)) return reject('account identity or exact model changed');
    if (!session.isPhysicalAgentEligible(agent)) return reject('physical agent is ineligible for this routing session');
    if (!antigravitySupportedModel(agent.config, member.model)) return reject('model is not supported by the direct agent');
    if (session.rejectDotFor && agent.config.type === 'dot') throw new UnsupportedDotInvocationError(session.rejectDotFor);
    const hardLimit = getModelHardLimit(`${member.directAgentAlias}:${member.model}`);
    if (session.requiredTokens > hardLimit) return reject(`context window ${hardLimit} is below required ${session.requiredTokens} tokens`);

    if (groupType) return this.inspectNativeMember(member, agent, usageWait);
    const usage = await inspectSubscriptionLimits(member, this.usageProvider, usageWait);
    if ('refusal' in usage) return reject(usage.refusal, usage.state, usage.quota && { provider: agent.config.type, resetTimestamp: usage.quota.resetTimestamp });
    return {
      diagnostic: { memberId: member.id, directAgentAlias: member.directAgentAlias, model: member.model, eligible: true, reason: 'eligible' },
      eligible: { member, agent, headroom: usage.headroom },
    };
  }

  /** A quota refusal from an earlier attempt is relevant only while that same member could still run. */
  private attemptedMemberUsageLimit(member: SyntheticModelMember, session: SyntheticRoutingSession, agent: Agent | undefined): MemberUsageLimit | undefined {
    const usage = session.failureUsageLimit(member.id, member.directAgentAlias, member.model, agent);
    if (!usage || !agent || !session.isPhysicalAgentEligible(agent) || !antigravitySupportedModel(agent.config, member.model)) return undefined;
    return session.requiredTokens <= getModelHardLimit(`${member.directAgentAlias}:${member.model}`) ? usage : undefined;
  }

  private async inspectNativeMember(member: SyntheticModelMember, agent: Agent, wait: SyntheticUsageWait) {
    const diagnostic = { memberId: member.id, directAgentAlias: member.directAgentAlias, model: member.model };
    const reject = (reason: string) => ({ diagnostic: { ...diagnostic, eligible: false, reason } });
    if (!await accountModelCompatible(agent, member.model)) return reject('selected model requires a newer CLI on this account');
    if (!await this.accountReady(agent)) return reject('direct account or runner is not ready');
    const usage = await inspectProviderAccountUsage(member, agent, { provider: this.usageProvider, readContext: this.accountCredentialContext, wait });
    if ('refusal' in usage) return { ...reject(usage.refusal), ...(usage.exhausted ? { exhaustedAccountKey: usage.accountKey } : {}) };
    return { diagnostic: { ...diagnostic, eligible: true, reason: usage.headroom === undefined ? 'eligible (quota unknown)' : 'eligible' }, eligible: { member, agent, ...usage } };
  }

  private deduplicateAccounts<T extends { diagnostic: SyntheticMemberDiagnostic; eligible?: EligibleMember; exhaustedAccountKey?: string }>(items: T[], pinned?: string): T[] {
    const exhausted = new Set(items.flatMap(item => item.exhaustedAccountKey ?? []));
    const selected = new Map<string, T>();
    for (const item of items) {
      const key = item.eligible?.accountKey;
      if (!key || exhausted.has(key)) continue;
      const previous = selected.get(key);
      if (!previous || item.eligible?.member.id === pinned) selected.set(key, item);
    }
    return items.map(item => {
      const key = item.eligible?.accountKey;
      if (!key || selected.get(key) === item) return item;
      return { ...item, eligible: undefined, diagnostic: { ...item.diagnostic, eligible: false,
        reason: exhausted.has(key) ? 'matching credential context usage cap reached' : 'duplicate credential context' } };
    });
  }

  private async accountConstraint(synthetic: { agent: SyntheticAgentConfig; model: SyntheticModelConfig }, session: SyntheticRoutingSession) {
    if (!isProviderAccountRoute(synthetic.agent)) return undefined;
    return await savedAccountBinding(this.database, session.taskId, providerAccountBindingKey(synthetic.agent.id, synthetic.model.id)) ??
      (!session.preflightOnly && session.pinnedMember && session.pinnedScope ? { memberId: session.pinnedMember, accountScope: session.pinnedScope } : undefined);
  }

  private routeMembers(synthetic: { model: SyntheticModelConfig }, binding: { memberId: string } | undefined) {
    return binding ? synthetic.model.members.filter(member => member.id === binding.memberId) : synthetic.model.members;
  }

  private preflightPinCompatible(member: EligibleMember, session: SyntheticRoutingSession) {
    // Before dispatch another alias may take over. A changed login/home on the formerly pinned alias cannot masquerade as that account.
    if (!session.preflightOnly || !session.pinnedScope) return true;
    if (member.member.id === session.pinnedMember || member.member.directAgentAlias === session.pinnedDirectAlias) {
      return member.member.id === session.pinnedMember && member.accountScope === session.pinnedScope;
    }
    return true;
  }

  async assertSubscriptionUsageAvailable(session: SyntheticRoutingSession): Promise<void> {
    const synthetic = await this.loadSyntheticModel(session.requestedAgentAlias, session.requestedModel, session.callId);
    this.assertDotPolicy(session.requestedAgentAlias, synthetic, session.rejectDotFor);
    if (!synthetic?.agent.enabled || !synthetic.model.enabled || !(isProviderAccountRoute(synthetic.agent) || synthetic.model.members.some(member => member.enabled && member.usageLimits))) return;
    const bound = await this.accountConstraint(synthetic, session);
    const members = this.routeMembers(synthetic, bound);
    const inspected = this.deduplicateAccounts(await Promise.all(members.map(member => this.inspectMember(member, session, 'brief', isProviderAccountRoute(synthetic.agent) ? synthetic.agent.providerAccountType : undefined))), session.pinnedMember);
    if (bound && inspected.some(item => item.eligible && item.eligible.accountScope !== bound.accountScope)) throw new Error('The task’s bound provider account login changed. No other account will resume it.');
    const diagnostics = inspected.map(item => !bound && item.eligible && !this.preflightPinCompatible(item.eligible, session) ?
      { ...item.diagnostic, eligible: false, reason: 'previously selected account identity changed' } : item.diagnostic);
    if (bound && !diagnostics.some(item => item.eligible)) throw new Error('The task’s bound provider account is not eligible. No other account will resume it.');
    if (isProviderAccountRoute(synthetic.agent) && !diagnostics.some(item => item.eligible)) {
      throw new SyntheticPoolExhaustedError(synthetic.agent.alias, synthetic.model.id, session.callId, diagnostics);
    }
    assertSubscriptionTelemetryReady(diagnostics);
  }

  private async nextCursor(key: string): Promise<number> {
    return this.database.transaction(trx => advanceRoutingCursor(trx, key));
  }

  private async choosePhysical(synthetic: { agent: SyntheticAgentConfig; model: SyntheticModelConfig }, session: SyntheticRoutingSession, eligible: EligibleMember[]) {
    const native = isProviderAccountRoute(synthetic.agent);
    const key = providerAccountBindingKey(synthetic.agent.id, synthetic.model.id);
    const bound = await this.accountConstraint(synthetic, session);
    const routed = bound ? eligible.filter(item => item.member.id === bound.memberId && item.accountScope === bound.accountScope) :
      eligible.filter(item => !native || this.preflightPinCompatible(item, session));
    if (!routed.length) throw new Error(bound ? 'The task’s bound provider account is not eligible. No other account will resume it.' : 'No eligible provider account with verified identity remains for this preflight.');
    const highestPriority = Math.max(...routed.map(item => item.member.priority));
    const tier = routed.filter(item => item.member.priority === highestPriority);
    return chooseMemberWithCapacity({
      pinnedMemberId: session.pinnedMember, defersOnCapacity: session.defersOnCapacity, strategy: synthetic.model.strategy,
      eligible: routed, tier, highestPriority, aliasCapacity: this.aliasCapacity,
      accountPick: native ? rows => pickProviderAccount(this.database, key, session.taskId, { candidates: rows, pinnedId: bound?.memberId ?? session.pinnedMember, preflightOnly: session.preflightOnly, eligible: routed, defersOnCapacity: session.defersOnCapacity }) : undefined,
      nextCursor: () => this.nextCursor(`${synthetic.agent.id}:${synthetic.model.id}`),
    });
  }

  async select(session: SyntheticRoutingSession, preparedPoolId?: string): Promise<SyntheticPhysicalSelection> {
    const synthetic = await this.loadSyntheticModel(session.requestedAgentAlias, session.requestedModel, session.callId);
    if (preparedPoolId && synthetic?.agent.id !== preparedPoolId) throw revokedReviewPool(session.requestedAgentAlias, session.requestedModel, session.callId);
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
    const binding = await this.accountConstraint(synthetic, session);
    const members = this.routeMembers(synthetic, binding);
    const inspected = this.deduplicateAccounts(await Promise.all(members.map(member => this.inspectMember(member, session, 'probe', isProviderAccountRoute(synthetic.agent) ? synthetic.agent.providerAccountType : undefined))), session.pinnedMember);
    const diagnostics = inspected.map(item => item.diagnostic);
    const eligible = inspected.flatMap(item => item.eligible ? [item.eligible] : []);
    if (eligible.length === 0) {
      if (binding) throw new Error('The task’s bound provider account is not eligible. No other account will resume it. ' + (diagnostics.map(item => item.reason).join('; ') || 'account identity or exact model changed'));
      throw new SyntheticPoolExhaustedError(synthetic.agent.alias, synthetic.model.id, session.callId, diagnostics);
    }

    const { chosen, selectionReason } = await this.choosePhysical(synthetic, session, eligible);

    return {
      virtualAgentAlias: synthetic.agent.alias, virtualAgentId: synthetic.agent.id,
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
      ...(isProviderAccountRoute(synthetic.agent) ? { accountGroup: true, physicalAccountScope: chosen.accountScope } : {}),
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

    const inspected = this.deduplicateAccounts(await Promise.all(synthetic.model.members.map(member => this.inspectMember(member, session, 'brief', isProviderAccountRoute(synthetic.agent) ? synthetic.agent.providerAccountType : undefined))));
    const eligible = inspected.flatMap(item => item.eligible ? [item.eligible] : []);
    const candidates = [...eligible].sort((a, b) => {
      const priority = b.member.priority - a.member.priority;
      if (priority !== 0) return priority;
      if (synthetic.model.strategy === 'usage_based') {
        const headroom = (b.headroom ?? 0) - (a.headroom ?? 0);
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
      ...(selection.accountGroup ? { routeKind: 'provider_account_group' } : {}),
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
        reason: `${selection.accountGroup ? 'Provider account' : 'Synthetic routing'} attempt ${selection.attemptNumber}`,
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
