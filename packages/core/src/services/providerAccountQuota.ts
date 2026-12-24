import { QUOTA_AWARE_ACCOUNT_PROVIDERS, type AccountGroupProvider, type AgentTankUsageWindow, type SyntheticModelMember } from '@propr/shared';
import type { Agent } from '../agents/types.js';
import type { ProviderAccountCredentialContext } from './providerAccountCredentialContext.js';
import type { SyntheticUsageSnapshot, SyntheticUsageSnapshotProvider, SyntheticUsageWait } from './syntheticRoutingTypes.js';

type ContextReader = (agent: Agent['config'], model: string) => Promise<ProviderAccountCredentialContext | undefined>;
export type NativeUsageAdmission = { headroom?: number; accountScope: string; accountKey: string }
  | { refusal: string; accountKey?: string; exhausted?: boolean };

function normalized(value: string) {
  return value.trim().toLowerCase().replace(/^antigravity[- ]/, '').replace(/[\s_.-]+/g, ' ');
}

/** Tank's shared buckets are not universal: AGY exposes distinct Gemini and
 * Claude/GPT pools, and narrower named model windows. Never apply an unrelated
 * bucket to the selected model or translate unknown bucket names into caps. */
function isApplicable(provider: AccountGroupProvider, modelId: string, window: Pick<AgentTankUsageWindow, 'model'>) {
  if (!window.model) return provider !== 'antigravity';
  const bucket = normalized(window.model.replace(/\s*(?:·\s*)?(?:weekly|daily|five[ -]?hour|5h|session)\s+limit(?:\s+remaining)?$/i, ''));
  const model = normalized(modelId);
  if (bucket === model) return true;
  if (provider === 'antigravity') {
    if (bucket === 'gemini') return model.startsWith('gemini ');
    if (bucket === 'claude and gpt') return model.startsWith('claude ') || model.startsWith('gpt ');
  }
  return provider === 'claude' && ['sonnet', 'opus', 'haiku', 'fable'].includes(bucket) && model.startsWith(`claude ${bucket} `);
}

function percentage(value: number | null | undefined): number[] {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? [value] : [];
}

/** Undefined is genuinely unmeasured, not an assumed 100% free quota. */
export function nativeQuotaHeadroom(provider: AccountGroupProvider, model: string, snapshot: SyntheticUsageSnapshot): number | undefined {
  if (!QUOTA_AWARE_ACCOUNT_PROVIDERS.includes(provider)) return undefined;
  const values = snapshot.windows !== undefined
    ? snapshot.windows.filter(window => ['session', 'five_hour', 'weekly', 'monthly', 'daily'].includes(window.type) && isApplicable(provider, model, window)).flatMap(window => percentage(window.used_percent))
    : legacyPercentages(provider, model, snapshot);
  return values.length ? 1 - Math.max(...values) / 100 : undefined;
}

function legacyPercentages(provider: AccountGroupProvider, model: string, snapshot: SyntheticUsageSnapshot): number[] {
  const exhaustion = snapshot.exhaustedModels?.some(scope => isApplicable(provider, model, { model: scope }));
  if (provider === 'antigravity') return exhaustion ? [100] : [];
  return [...percentage(snapshot.sessionPercent), ...percentage(snapshot.weeklyPercent), ...(exhaustion ? [100] : [])];
}

/** Identity is execution-scoped and independent of monitoring mode. Only a
 * fresh, proven usage sample can affect eligibility. No quota source (or a
 * missing/unrelated quota bucket) means ordinary round robin, not refusal. */
async function optionalQuotaSnapshot(provider: SyntheticUsageSnapshotProvider, alias: string, wait: SyntheticUsageWait) {
  try {
    const reading = provider.getReading ? await provider.getReading(alias, undefined, wait) : undefined;
    const snapshot = reading ? reading.state === 'fresh' ? reading.snapshot : null : await provider.getSnapshot(alias);
    if (!snapshot) return null;
    const age = Date.now() - snapshot.capturedAt.getTime();
    const maxAge = Number(process.env.SYNTHETIC_USAGE_FRESHNESS_MS) || 300_000;
    return Number.isFinite(age) && age >= -5_000 && age <= maxAge ? snapshot : null;
  } catch { return null; }
}

export async function inspectProviderAccountUsage(member: Pick<SyntheticModelMember, 'directAgentAlias' | 'model'>,
    agent: Agent, options: { provider: SyntheticUsageSnapshotProvider; readContext: ContextReader; wait: SyntheticUsageWait }): Promise<NativeUsageAdmission> {
  const { provider, readContext, wait } = options;
  const initial = await readContext(agent.config, member.model);
  if (!initial) return { refusal: 'physical credential context unavailable (check shared private credential root and login)' };
  let headroom: number | undefined;
  if (initial.mayUseTankQuota && QUOTA_AWARE_ACCOUNT_PROVIDERS.includes(agent.config.type as AccountGroupProvider)) {
    const snapshot = await optionalQuotaSnapshot(provider, member.directAgentAlias, wait);
    if (snapshot?.accountScope && initial.tankIdentity && snapshot.tankIdentity === initial.tankIdentity && snapshot.directAgentAlias === member.directAgentAlias) {
      headroom = nativeQuotaHeadroom(agent.config.type as AccountGroupProvider, member.model, snapshot);
    }
  }
  const current = await readContext(agent.config, member.model);
  if (!current || current.scope !== initial.scope || current.accountKey !== initial.accountKey) {
    return { refusal: 'physical credential context changed during admission' };
  }
  // Monitor identity/proof can change during a normal token refresh while the
  // actual selected login remains unchanged. Discard only its quota evidence.
  if (!current.mayUseTankQuota || current.tankIdentity !== initial.tankIdentity) headroom = undefined;
  if (headroom === 0) return { refusal: 'usage cap reached', accountKey: current.accountKey, exhausted: true };
  return { headroom, accountScope: current.scope, accountKey: current.accountKey };
}
