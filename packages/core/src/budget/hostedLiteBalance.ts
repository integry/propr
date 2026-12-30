import type { Knex } from 'knex';
import type { HostedLiteBalanceView, HostedLiteCreditView } from '@propr/shared';

/** An already authorized actor's exact instance binding, never URL parameters.
 * An unbound instance has no balance to show (not even a zero balance). */
type BoundInstance = Readonly<{
    accountId: string; tenantId: string; instanceId: string; runtimeGeneration: string; scopeRevision: number;
}>;

type LedgerGrant = HostedLiteCreditView & { kind: 'monthly' | 'trial' | 'pack'; receipt: string };
/** A trusted adapter must authenticate a fresh, scoped read. The balance
 * payload mirrors Routing's readLiteBalance; scope is the adapter's verified
 * operation context, not a value accepted from the browser. */
type ReadAtAuthority = (scope: BoundInstance) => Promise<{
    scope: BoundInstance;
    balance: { grants: LedgerGrant[]; spendableSeconds: number };
}>;

const unavailable = (): HostedLiteBalanceView => ({ state: 'unavailable' });
const id = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 255 && v.trim() === v && !/\p{Cc}/u.test(v);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

async function boundTime(db: Knex, s: BoundInstance): Promise<number | null> {
    const rows = await db.raw(`SELECT unixepoch() AS now FROM hosted_execution_binding WHERE singleton = 1
        AND account_id = ? AND tenant_id = ? AND instance_id = ? AND runtime_generation = ? AND scope_revision = ?
        AND starts_at <= unixepoch() AND unixepoch() < ends_at`,
    [s.accountId, s.tenantId, s.instanceId, s.runtimeGeneration, s.scopeRevision]) as { now: number }[];
    return rows[0]?.now ?? null;
}

function matchesScope(a: BoundInstance, b: BoundInstance): boolean {
    return !!a && a.accountId === b.accountId && a.tenantId === b.tenantId && a.instanceId === b.instanceId &&
        a.runtimeGeneration === b.runtimeGeneration && a.scopeRevision === b.scopeRevision;
}

function validGrant(g: LedgerGrant, readAt: number): boolean {
    return !!g && ['monthly', 'trial', 'pack'].includes(g.kind) && id(g.receipt) &&
        integer(g.remainingSeconds) && g.remainingSeconds <= 2147483647 && integer(g.expiresAt) &&
        g.expiresAt > readAt && g.expiresAt <= 8640000000000 && typeof g.spendable === 'boolean';
}

function project(balance: Awaited<ReturnType<ReadAtAuthority>>['balance'], readAt: number): HostedLiteBalanceView {
    if (!balance || !Array.isArray(balance.grants) || !integer(balance.spendableSeconds)) return unavailable();
    const result: Extract<HostedLiteBalanceView, { state: 'available' }> = {
        state: 'available', readAt, spendableSeconds: 0, allowance: null, packs: [],
    };
    const seen = new Set<string>();
    for (const g of balance.grants) {
        if (!validGrant(g, readAt)) return unavailable();
        const key = g.kind + ':' + g.receipt;
        if (seen.has(key)) return unavailable();
        seen.add(key);
        const credit = { remainingSeconds: g.remainingSeconds, expiresAt: g.expiresAt, spendable: g.spendable };
        if (g.kind === 'pack') result.packs.push(credit);
        else if (!result.allowance) result.allowance = { ...credit, kind: g.kind };
        else return unavailable();
        if (g.spendable) result.spendableSeconds += g.remainingSeconds;
    }
    // Never reinterpret frozen grants as spendable or guess missing credit.
    return result.spendableSeconds === balance.spendableSeconds ? result : unavailable();
}

/** Never caches across users, authorizes a run or infers balances from local
 * settings/tasks. Recheck the binding after asynchronous I/O so an in-flight
 * read cannot leak the previous tenant's snapshot during reassignment. */
export async function readHostedLiteBalance(db: Knex, expected: BoundInstance, read: ReadAtAuthority): Promise<HostedLiteBalanceView> {
    const { accountId, tenantId, instanceId, runtimeGeneration, scopeRevision } = expected;
    if (db.isTransaction || ![accountId, tenantId, instanceId, runtimeGeneration].every(id) ||
        !integer(scopeRevision) || !scopeRevision) return unavailable();
    const scope = Object.freeze({ accountId, tenantId, instanceId, runtimeGeneration, scopeRevision });
    try {
        if (await boundTime(db, scope) === null) return unavailable();
        const { scope: reply, balance } = await read(scope);
        if (!matchesScope(reply, scope)) return unavailable();
        const readAt = await boundTime(db, scope);
        return readAt === null ? unavailable() : project(balance, readAt);
    } catch {
        return unavailable();
    }
}
