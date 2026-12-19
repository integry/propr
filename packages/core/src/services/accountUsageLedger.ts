import { createHash, randomUUID } from 'node:crypto';
import { AGENT_TANK_HISTORY_RETENTION_DAYS } from '@propr/shared';
import type { Knex } from 'knex';
import type { UsageFailure, UsageFailureKind } from './accountUsageFailure.js';
import type { AgentTankUsageWindow } from './agentTankTypes.js';

export const ACCOUNT_USAGE_FRESH_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 15_000;
const LEASE_MS = 30_000;
// Shared by every API/worker against this database; bound real probe fan-out even for manual refresh-all.
const MAX_ACTIVE_PROBES = 2;
function retentionMs(): number {
  const ms = Number(process.env.AGENT_TANK_LAST_KNOWN_MAX_AGE_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : 24 * 60 * 60_000;
}
const TABLE = 'account_usage_snapshots';
const HISTORY_RETENTION_MS = AGENT_TANK_HISTORY_RETENTION_DAYS * 24 * 60 * 60_000;
export type UsageAccount = { alias: string; provider: string; scope: string };
export type UsageSample = { measuredAt: number; windows: AgentTankUsageWindow[] };
export type AccountUsage = {
  account: UsageAccount; state: 'fresh' | 'stale' | 'unknown' | 'error'; sample?: UsageSample;
  failure?: UsageFailureKind; retryAt?: number;
  operatorRefreshVerified?: true;
  identityUnverified?: true;
};
export type UsageMeasurement = UsageSample | UsageFailure | 'discarded' | 'identity_unverified' | undefined;
type Measure = () => Promise<UsageMeasurement>;
interface RefreshPolicy { operator?: boolean; force?: boolean; retryPartial?: boolean; freshMs?: number }
interface Row {
  failure_kind: UsageFailureKind | null;
  windows_json: string | null; measured_at: number | null; outcome: 'success' | 'error' | null;
  success_started_at: number | null; success_owner: string | null;
  lease_owner: string | null; lease_until: number; retry_after: number; touched_at: number;
}

/** Configuration identity, not provider name, owns the sample. Never persist URLs, credentials or paths. */
export function usageAccount(alias: string, provider: string, identity: string[]): UsageAccount {
  return { alias, provider, scope: createHash('sha256').update(JSON.stringify([alias, provider, ...identity])).digest('hex') };
}

export class AccountUsageLedger {
  constructor(private readonly db: Knex, private readonly now = Date.now) {}

  async read(account: UsageAccount, freshMs = ACCOUNT_USAGE_FRESH_MS): Promise<AccountUsage> {
    const row = await this.row(account);
    if (row?.failure_kind === 'identity_unverified') return { account, state: 'unknown', identityUnverified: true };
    const now = this.now();
    const captured = Number(row?.measured_at);
    let sample: UsageSample | undefined;
    if (row?.windows_json && row.measured_at != null && captured <= now && now - captured <= retentionMs()) {
      let windows: unknown;
      try { windows = JSON.parse(row.windows_json); } catch { return { account, state: 'error' }; }
      if (Array.isArray(windows) && windows.length) sample = { measuredAt: captured, windows };
    }
    const state = row?.outcome === 'error' ? 'error' : !sample ? 'unknown' : now - sample.measuredAt > freshMs ? 'stale' : 'fresh';
    if (state === 'error' && row?.failure_kind) {
      return { account, state, sample, failure: row.failure_kind, retryAt: row.retry_after };
    }
    return { account, state, sample };
  }

  private row(account: UsageAccount): Promise<Row | undefined> {
    return this.db(TABLE).where({ scope: account.scope }).first<Row>();
  }

  private eligible(account: UsageAccount, policy: RefreshPolicy, now: number) {
    const claim = this.db(TABLE).where({ scope: account.scope }).andWhere('lease_until', '<=', now);
    // 'force' also means a post-call accounting read. Only an explicit operator
    // refresh may bypass the provider throttle, never another owner's lease.
    claim.andWhere(q => {
      q.where('retry_after', '<=', now);
      if (policy.operator) q.orWhere('failure_kind', 'rate_limit');
    });
    if (!policy.force) claim.andWhere(q => {
      q.whereNull('measured_at').orWhere('measured_at', '<', now - (policy.freshMs ?? ACCOUNT_USAGE_FRESH_MS))
        .orWhere('measured_at', '>', now).orWhere('outcome', 'error');
      // Keep other windows usable. Throttle partial retries by probe completion,
      // not the upstream measurement timestamp, even across competing workers.
      if (policy.retryPartial) q.orWhere('touched_at', '<=', now - FAILURE_BACKOFF_MS);
    });
    return claim;
  }

  /** Poll read-only while other accounts occupy the slots. The UPDATE still arbitrates every race. */
  private async waitForSlot(account: UsageAccount, policy: RefreshPolicy, deadline: number) {
    while (performance.now() < deadline) {
      const now = this.now();
      const eligible = await this.eligible(account, policy, now)
        .first(this.db.raw('(SELECT COUNT(*) FROM ?? WHERE lease_until > ?) AS active', [TABLE, now]));
      // Join this account's owner, or return a fresh/backed-off reading, as before.
      if (!eligible) return false;
      if (Number(eligible.active) < MAX_ACTIVE_PROBES) return performance.now() < deadline;
      await new Promise(resolve => setTimeout(resolve, Math.min(75, deadline - performance.now())));
    }
    return false;
  }

  /** Win in one conditional SQL update; independent processes cannot both own the same measurement. */
  private async claim(account: UsageAccount, owner: string, policy: RefreshPolicy, deadline: number) {
    await this.db(TABLE).insert({ scope: account.scope, touched_at: this.now() }).onConflict('scope').ignore();
    do {
      const now = this.now();
      const won = await this.eligible(account, policy, now)
        .andWhereRaw('(SELECT COUNT(*) FROM ?? WHERE lease_until > ?) < ?', [TABLE, now, MAX_ACTIVE_PROBES])
        .update({ lease_owner: owner, lease_until: now + LEASE_MS, touched_at: now });
      if (Number(won) === 1) return true;
    } while (await this.waitForSlot(account, policy, deadline));
    return false;
  }

  /** Abandon only our own unused claim when SQLite contention consumed the remaining budget. */
  private async startProbe(account: UsageAccount, owner: string, measure: Measure,
    timing: { started: number; deadline: number; afterCall?: boolean; onSettled?: () => Promise<void> }): Promise<void> {
    if (timing.afterCall && performance.now() >= timing.deadline) {
      await this.db(TABLE).where({ scope: account.scope, lease_owner: owner }).update({ lease_owner: null, lease_until: 0 });
      return;
    }
    const collected = this.collect(account, owner, timing.started, measure).catch(() => false);
    void collected.then(changed => changed && timing.onSettled ? timing.onSettled() : undefined).catch(() => undefined);
    const remaining = timing.deadline - performance.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([collected, new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); })]); }
    finally { clearTimeout(timer); }
  }

  private async waitForOwner(account: UsageAccount, deadline: number) {
    while (performance.now() < deadline) {
      const row = await this.row(account);
      if (!row?.lease_owner || row.lease_until <= this.now()) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(75, deadline - performance.now())));
    }
  }

  /** A caller can stop waiting without releasing a live probe. Dead owners expire; their late replies cannot publish. */
  async refresh(account: UsageAccount, measure: Measure, options: RefreshPolicy & {
    afterCall?: boolean; waitMs?: number; onSettled?: () => Promise<void>
  } = {}): Promise<AccountUsage> {
    const freshMs = options.freshMs ?? ACCOUNT_USAGE_FRESH_MS;
    const requested = this.now(), deadline = performance.now() + Math.max(0, options.waitMs ?? 2500);
    const unavailable: AccountUsage = { account, state: 'unknown' };
    let owner = randomUUID();
    const won = await this.claim(account, owner, options, deadline);
    const timing = { started: requested, deadline, afterCall: options.afterCall, onSettled: options.onSettled };
    if (won) await this.startProbe(account, owner, measure, timing);
    else await this.waitForOwner(account, deadline);
    if (!options.afterCall) return this.readRefreshResult(account, freshMs, options.operator && won ? owner : undefined);

    // A joined probe may have already read the CLI before the model returned. Its commit time is
    // not proof of a post-call observation. Join only provably later starts, or obtain our own claim.
    const row = await this.row(account);
    if (row?.outcome === 'success' && (row.success_owner === owner || Number(row.success_started_at) > requested))
      return this.read(account, freshMs);
    // The joined owner may have crashed. Let the conditional claim below check
    // lease expiry and backoff atomically instead of relying on an owner ID.
    if (won || performance.now() >= deadline || !row) return unavailable;
    owner = randomUUID();
    if (!await this.claim(account, owner, { force: true }, deadline)) return unavailable;
    await this.startProbe(account, owner, measure, { ...timing, started: this.now() });
    const completed = await this.row(account);
    return completed?.success_owner === owner && completed.outcome === 'success' ? this.read(account, freshMs) : unavailable;
  }

  private async readRefreshResult(account: UsageAccount, freshMs: number, operatorOwner?: string): Promise<AccountUsage> {
    const reading = await this.read(account, freshMs);
    if (!operatorOwner || reading.state !== 'fresh') return reading;
    const committed = await this.row(account);
    // A joined/ongoing probe or a retained older reading is not a receipt
    // for this operator request, even if a number is available to display.
    return committed?.outcome === 'success' && committed.success_owner === operatorOwner
      && committed.measured_at === reading.sample?.measuredAt
      ? { ...reading, operatorRefreshVerified: true } : reading;
  }

  private async prune(now: number): Promise<void> {
    const snapshotRetention = retentionMs();
    await this.db(TABLE).where('touched_at', '<', now - snapshotRetention)
      .andWhere('lease_until', '<=', now).andWhere('retry_after', '<=', now)
      // A still-visible historical sample outlives the normal snapshot. Its
      // account mask must not disappear merely because a different alias ran.
      .andWhere(row => row.whereNull('failure_kind').orWhereNot('failure_kind', 'identity_unverified')
        .orWhere('touched_at', '<', now - Math.max(snapshotRetention, HISTORY_RETENTION_MS))).del();
  }

  private async collect(account: UsageAccount, owner: string, startedAt: number, measure: Measure) {
    const owned = () => this.db(TABLE).where({ scope: account.scope, lease_owner: owner }).andWhere('lease_until', '>', this.now());
    const renewUntil = this.now() + 15 * 60_000;
    const timer = setInterval(() => {
      if (this.now() >= renewUntil) { clearInterval(timer); return; }
      void owned().update({ lease_until: this.now() + LEASE_MS }).catch(() => {});
    }, LEASE_MS / 3);
    timer.unref();
    try {
      const result = await measure().catch(() => undefined);
      const now = this.now();
      const release = { lease_owner: null, lease_until: 0, touched_at: now };
      if (result === 'identity_unverified') {
        const changed = await owned().update({ ...release, outcome: 'error', failure_kind: 'identity_unverified',
          windows_json: null, measured_at: null, success_owner: null, success_started_at: null, retry_after: now + FAILURE_BACKOFF_MS });
        return changed > 0;
      }
      if (result === 'discarded') {
        await owned().update(release);
        return false;
      }
      const sample = result && 'windows' in result ? result : undefined;
      let changed: number;
      if (!sample || !Number.isFinite(sample.measuredAt) || sample.measuredAt > now || now - sample.measuredAt > retentionMs() || !sample.windows.length) {
        const failure = result && 'failure' in result ? result : undefined;
        // Only a valid committed sample clears an identity mismatch. Failed
        // retries also cannot shorten a still-active Retry-After.
        changed = await owned().update({ ...release, outcome: 'error',
          failure_kind: this.db.raw("CASE WHEN failure_kind = 'identity_unverified' OR (failure_kind = 'rate_limit' AND retry_after > ?) THEN failure_kind ELSE ? END",
            [now, failure?.failure ?? null]),
          retry_after: this.db.raw('max(retry_after, ?)', [now + (failure?.retryAfterMs ?? FAILURE_BACKOFF_MS)]),
        });
      } else {
        changed = await owned().andWhere(q => q.whereNull('measured_at').orWhere('measured_at', '<=', sample.measuredAt))
          .update({ ...release, outcome: 'success', failure_kind: null, success_started_at: startedAt, success_owner: owner, windows_json: JSON.stringify(sample.windows), measured_at: sample.measuredAt,
            retry_after: now - sample.measuredAt > ACCOUNT_USAGE_FRESH_MS ? now + FAILURE_BACKOFF_MS : 0 });
        if (!changed) changed = await owned().update({ ...release, retry_after: this.db.raw('max(retry_after, ?)', [now + FAILURE_BACKOFF_MS]) });
      }
      await this.prune(now);
      return changed > 0;
    } finally { clearInterval(timer); }
  }
}
