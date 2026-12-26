import { reservedAccountAlias, type AgentTankUsageWindow } from '@propr/shared';
import type { Knex } from 'knex';
import { DOT_AUTOMATION_REFUSAL, DOT_PLAYGROUND_REFUSAL, type SyntheticAgentConfig, type SyntheticUsageLimits } from '@propr/shared';
import type { Agent, AgentExecutionResult, AnalysisResult } from '../agents/types.js';
import { directUsageLimitRetry, earliestUsageLimit, type MemberUsageLimit, type UsageLimitRetry } from './syntheticUsageLimit.js';
export { usageLimitProviderLabel, isSyntheticPoolFailureMessage, type UsageLimitRetry } from './syntheticUsageLimit.js';

export interface SyntheticUsageSnapshot {
  directAgentAlias: string;
  capturedAt: Date;
  /** Internal verified account scope; never render, log, or include in routing metadata. */
  accountScope?: string;
  /** Private proof tying a bundled usage sample to its independently bound execution login. */
  tankIdentity?: string;
  exhaustedModels?: string[];
  /** Full normalized quota windows (native groups only); legacy pool cap semantics stay unchanged. */
  windows?: AgentTankUsageWindow[];
  sessionPercent?: number;
  weeklyPercent?: number;
  /** When the session window resets, from the countdown Agent Tank reported at `capturedAt`. */
  sessionResetsAt?: Date;
  /** When the measured account-wide weekly window resets. */
  weeklyResetsAt?: Date;
}

export type SubscriptionTelemetryState = 'fresh' | 'stale' | 'unknown' | 'error' | 'disabled' | 'wrong_account';
export type SyntheticUsageReading = { state: SubscriptionTelemetryState; snapshot: SyntheticUsageSnapshot | null };

export type SyntheticUsageWait = 'brief' | 'probe';

export interface SyntheticUsageSnapshotProvider {
  getSnapshot(directAgentAlias: string): Promise<SyntheticUsageSnapshot | null>;
  getReading?(directAgentAlias: string, limits?: SyntheticUsageLimits, wait?: SyntheticUsageWait): Promise<SyntheticUsageReading>;
}

export interface SyntheticMemberDiagnostic {
  memberId: string;
  directAgentAlias: string;
  model: string;
  eligible: boolean;
  telemetryState?: SubscriptionTelemetryState;
  reason: string;
  /** Deliberately disabled members do not participate in exhaustion. */
  disabled?: true;
  /** Verified quota refusal for this exact member. Missing means a different or unknown blocker. */
  usageLimit?: Readonly<MemberUsageLimit>;
}

export interface SyntheticPhysicalSelection {
  virtualAgentAlias: string;
  /** Stable identity of a pool; never infer it from a reused alias on failover. */
  virtualAgentId?: string;
  virtualModel: string;
  physicalAgent: Agent;
  physicalAgentAlias: string;
  physicalModel: string;
  memberId?: string;
  callId: string;
  attemptNumber: number;
  selectionReason: string;
  requiredTokens: number;
  diagnostics: SyntheticMemberDiagnostic[];
  synthetic: boolean;
  /** Group rotation chooses an account for a new run, never retries work under another credential. */
  accountGroup?: boolean;
  physicalAccountScope?: string;
}

export type RestrictedDotInvocation = 'automation' | 'playground';

export class UnsupportedDotInvocationError extends Error {
  constructor(invocation: RestrictedDotInvocation) {
    super(invocation === 'automation' ? DOT_AUTOMATION_REFUSAL : DOT_PLAYGROUND_REFUSAL);
    this.name = 'UnsupportedDotInvocationError';
  }
}

export interface BeginSyntheticRoutingOptions {
  taskId?: string;
  requestedAgentAlias: string;
  requestedModel?: string;
  /** Prompt plus output/runtime reserve. This constraint is immutable for retries. */
  requiredTokens?: number;
  promptTokens?: number;
  outputReserveTokens?: number;
  callId?: string;
  /** Reject physical agents that cannot satisfy call-specific runtime constraints. */
  physicalAgentEligibility?: (agent: Agent) => boolean;
  /** Refuse the entire route, not merely the Dot member, for these invocation types. */
  rejectDotFor?: RestrictedDotInvocation;
  /**
   * A member chosen by an earlier capacity pre-check (possibly before a job
   * deferral). The first selection reuses it without advancing the round-robin
   * cursor while it stays eligible.
   */
  pinnedMemberId?: string;
  /** Verified login scope of a native account selected before a task row existed. */
  pinnedAccountScope?: string;
  pinnedDirectAlias?: string;
  /** A queue precheck can reuse existing binding, but cannot create a new binding until launch. */
  preflightOnly?: boolean;
  /**
   * Selection for a deferrable job: when no member of the chosen priority tier
   * (or the direct agent) has room under its per-agent ceiling, throw
   * AgentCapacityError instead of picking one that will wait at admission.
   */
  deferOnCapacity?: boolean;
}

export interface SyntheticRoutingServiceOptions {
  database?: Knex;
  loadSyntheticConfigs?: () => Promise<SyntheticAgentConfig[]>;
  getDirectAgent: (alias: string) => Agent | undefined;
  usageSnapshotProvider?: SyntheticUsageSnapshotProvider;
  accountReady?: (agent: Agent) => Promise<boolean>;
  accountCredentialContext?: (agent: Agent['config'], model: string) => Promise<import('./providerAccountCredentialContext.js').ProviderAccountCredentialContext | undefined>;
  now?: () => Date;
  /** Whether a direct agent alias has room under its per-agent ceiling (advisory). */
  aliasCapacity?: (directAgentAlias: string) => Promise<boolean>;
}

export class SyntheticPoolExhaustedError extends Error {
  readonly usageLimitRetry?: Readonly<UsageLimitRetry>;
  constructor(
    public readonly virtualAgentAlias: string,
    public readonly virtualModel: string,
    public readonly callId: string,
    public readonly diagnostics: SyntheticMemberDiagnostic[],
  ) {
    const details = diagnostics.length === 0
      ? 'no configured members'
      : diagnostics.map(item => `${item.directAgentAlias}:${item.model} (${item.reason})`).join('; ');
    super(`${reservedAccountAlias(virtualAgentAlias) ? 'Provider account group unavailable' : 'Synthetic pool exhausted'} for '${virtualAgentAlias}:${virtualModel}' [call ${callId}]: ${details}`);
    this.name = 'SyntheticPoolExhaustedError';
    const active = diagnostics.filter(item => !item.disabled);
    // Native account groups have different pinning/admission semantics; only a
    // genuine synthetic pool's exhausted eligible set is a quota retry.
    if (!reservedAccountAlias(virtualAgentAlias) && active.length && active.every(item => !item.eligible && item.usageLimit)) {
      const limits = active.map(item => item.usageLimit!);
      const { resetTimestamp, minimumRetryDelayMs } = earliestUsageLimit(limits);
      const rawErrorMessage = active.map(item => `${item.directAgentAlias}:${item.model} (usage limit reached)`).join('; ');
      this.usageLimitRetry = Object.freeze({ name: 'UsageLimitError', message: this.message, rawErrorMessage, pool: true,
        resetTimestamp, minimumRetryDelayMs, providers: Object.freeze([...new Set(limits.map(limit => limit.provider))]) });
    }
  }

  /**
   * Total provider-reported cost of the physical attempts that ran in the
   * analyze call this error ended. Set only when at least one attempt ran and
   * every attempt reported a valid cost; otherwise the spend is unknown.
   */
  providerCostUsd?: number;
  /** Physical attempts that ran in the analyze call this error ended; 0 means nothing was spent. */
  analysisAttempts?: number;
}

/** An exhausted pool can schedule a quota retry only from first-hand structured diagnostics. */
export function syntheticUsageLimitRetry(error: unknown): Readonly<UsageLimitRetry> | undefined {
  return error instanceof SyntheticPoolExhaustedError ? error.usageLimitRetry : undefined;
}

/** A mixed route with a real quota refusal must not be retried as a transient provider request. */
export function syntheticPoolHasQuotaRefusal(error: unknown): boolean {
  return error instanceof SyntheticPoolExhaustedError && error.diagnostics.some(item => !!item.usageLimit);
}

/** Shared job decision: never consult an aggregate's display text for quota evidence. */
export function usageLimitRetry(error: unknown, allowLegacyDirectMessage = false): Readonly<UsageLimitRetry> | undefined {
  return error instanceof SyntheticPoolExhaustedError ? error.usageLimitRetry : directUsageLimitRetry(error, allowLegacyDirectMessage);
}

/**
 * A configured pool may become usable when a telemetry sample is refreshed.
 * Only emitted by the queue's pre-launch admission check, never after a paid
 * invocation or PR side effects have begun.
 */
export class SubscriptionUsageWaitError extends Error {
  constructor(public readonly diagnostics: SyntheticMemberDiagnostic[]) {
    super('Waiting for fresh subscription usage: ' + [...new Set(diagnostics.map(item => item.directAgentAlias))].join(', '));
    this.name = 'SubscriptionUsageWaitError';
  }
}

/** A capacity wait never consumes a member: no failover, no failed attempt. */
function isCapacityWait(names: Array<string | undefined>, texts: unknown[]): boolean {
  if (names.some(name => name === 'AgentCapacityError' || name === 'AgentCapacityWaitTimeoutError')) return true;
  return texts.some(text => typeof text === 'string' && /waiting for agent capacity/i.test(text));
}

/** A returned or thrown failure that only waited for agent capacity; it reached no provider. */
export function isCapacityWaitFailure(failure: unknown): boolean {
  const value = failure as { name?: string; errorName?: string; message?: string; error?: string } | null;
  return !!value && isCapacityWait([value.name, value.errorName], [value.message, value.error]);
}

export function isUnspentAnalysisStop(error: unknown, invoked: boolean): boolean {
  return isCapacityWaitFailure(error) || (!invoked && error instanceof SyntheticPoolExhaustedError);
}

export function resultFailure(result: AnalysisResult | AgentExecutionResult): Error {
  const error = new Error(result.error || 'Physical agent execution failed');
  const resultError = result as typeof result & { errorName?: string; errorCode?: string };
  if (resultError.errorName) error.name = resultError.errorName;
  if (resultError.errorCode) (error as Error & { code?: string }).code = resultError.errorCode;
  return error;
}

/**
 * What one physical analyze attempt adds to its call's total. A failed result
 * that only waited for capacity reached no provider: it costs nothing and is
 * not a spent attempt.
 */
export function analysisAttemptCost(result: { success: boolean; providerCostUsd?: number; error?: string }): { spent: boolean; providerCostUsd: number | undefined } {
  if (!result.success && result.providerCostUsd === undefined && isCapacityWaitFailure(result)) return { spent: false, providerCostUsd: 0 };
  return { spent: true, providerCostUsd: result.providerCostUsd };
}

/** Adds a valid cost to a known total; an unknown total or an invalid cost leaves the total unknown. */
export function addKnownCost(total: number | undefined, cost: number | undefined): number | undefined {
  return total !== undefined && cost !== undefined && Number.isFinite(cost) && cost >= 0 ? total + cost : undefined;
}

/**
 * What the analyze call ended by an error had already spent. Route exhaustion
 * and capacity waits both end a call without adding spend of their own, so
 * they carry the attempts that ran before them.
 */
interface AnalysisSpendCarrier {
  /** Physical attempts that reached a provider in the ended analyze call; 0 means nothing was spent. */
  analysisAttempts?: number;
  /** Their total, set only when at least one ran and each reported a valid cost. */
  providerCostUsd?: number;
}

function analysisSpendCarrier(error: unknown): AnalysisSpendCarrier | undefined {
  if (error instanceof SyntheticPoolExhaustedError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'AgentCapacityError' || name === 'AgentCapacityWaitTimeoutError' ? error as AnalysisSpendCarrier : undefined;
}

/** Record on a route-exhaustion or capacity-wait error what the analyze call it ended had already spent. */
export function withAnalysisSpend(error: unknown, attempts: number, providerCostUsd: number | undefined): unknown {
  const carrier = analysisSpendCarrier(error);
  if (carrier) {
    carrier.analysisAttempts = attempts;
    if (attempts > 0) carrier.providerCostUsd = providerCostUsd;
  }
  return error;
}

/** Whether the error ended an analyze call in which no physical attempt reached a provider. */
export function endedAnalysisWithoutSpend(error: unknown): boolean {
  const carrier = analysisSpendCarrier(error);
  if (!carrier) return false;
  // A capacity wait raised outside a routing session has no attempts behind it.
  return carrier.analysisAttempts === 0 || (carrier.analysisAttempts === undefined && !(error instanceof SyntheticPoolExhaustedError));
}

/** The known spend carried by a route-exhaustion or capacity-wait error, if any. */
export function exhaustedRouteProviderCost(error: unknown): number | undefined {
  const carrier = analysisSpendCarrier(error);
  if (!carrier || !carrier.analysisAttempts) return undefined;
  const cost = carrier.providerCostUsd;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

export function isNonRetryableSyntheticFailure(error: unknown): boolean {
  const value = error as {
    name?: string;
    code?: string;
    message?: string;
    error?: string;
    errorName?: string;
    errorCode?: string;
    terminationReason?: string;
  };
  const names = [value?.name, value?.errorName];
  const codes = [value?.code, value?.errorCode];
  const terminationReason = typeof value?.terminationReason === 'string'
    ? value.terminationReason.trim().toLowerCase()
    : undefined;
  // A transcript or setup log may quote cancellation, security or context-limit
  // messages without reporting that outcome. Classify only the failure fields
  // (or a directly thrown string), never arbitrary logs or object stringification.
  const message = [value?.message, value?.error]
    .filter((item): item is string => typeof item === 'string' && item.length > 0)
    .join('\n') || (typeof error === 'string' ? error : '');
  // Generic abort names/codes are also emitted for provider timeouts and
  // interrupted transports. Only explicit task-cancellation errors stop
  // failover; an unqualified AbortError/ABORT_ERR/ERR_CANCELED remains retryable.
  if (isCapacityWait(names, [value?.message, value?.error])) return true;
  if (names.some(name => name && ['AgentAdmissionNestingError', 'ExecutionAbortedError', 'IndexingCancelledError', 'SecurityException', 'ContextTokenLimitError'].includes(name))) return true;
  if (codes.some(code => code && ['SECURITY_POLICY_VIOLATION', 'INVALID_CONFIGURATION', 'PROMPT_TOO_LARGE'].includes(code))) return true;
  if (terminationReason && ['user_cancelled', 'user_canceled'].includes(terminationReason)) return true;
  const explicitCancellation = /\btask\s+(?:was\s+)?(?:aborted|cancelled|canceled)\b|\b(?:execution|request|operation|call)\s+(?:was\s+)?(?:aborted|cancelled|canceled)\s+by\s+(?:the\s+)?(?:user|operator)\b|\b(?:aborted|cancelled|canceled)\s+by\s+(?:the\s+)?(?:user|operator)\b|\b(?:user|operator)\s+(?:requested\s+)?(?:aborted|cancelled|canceled|cancell?ation)\b|\b(?:user|task)[-_\s]+cancell?ation\b|\bcancell?ation\s+(?:was\s+)?requested\s+by\s+(?:the\s+)?(?:user|operator)\b/i;
  if (explicitCancellation.test(message)) return true;
  return /nested agent execution refused|security[- ]policy|security violation|invalid (?:user )?configuration|prompt (?:is )?too (?:large|long)|exceeds (?:the )?(?:model )?context window|context token limit/i.test(message);
}
