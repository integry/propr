import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

interface Binding { revision: string; login: string; canonical: string }
const loginFingerprint = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
function validBinding(value: unknown): value is Binding {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as Partial<Binding>;
    return typeof candidate.revision === 'string' && loginFingerprint(candidate.login) && loginFingerprint(candidate.canonical);
}

export interface ClaudeUsageFile extends Binding {
    root: string; key: string; digest: string; prior: Binding | null;
}
export interface UsageRenewalReceipt { before: string; after: string; login: string }

export function validUsageRenewalReceipt(receipt: UsageRenewalReceipt | undefined): boolean {
    const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    return !!receipt && digest(receipt.before) && digest(receipt.after)
        && loginFingerprint(receipt.login);
}

const bindingKey = (key: string) => key + ':claude-renewal';

/** One durable row per store, never a chain of credentials. Its absence is
 * exactly the pre-renewal scope. Only our own verified write can create it. */
export async function claudeUsageFile(input: Omit<ClaudeUsageFile, 'canonical' | 'prior'>): Promise<ClaudeUsageFile> {
    const { key, revision, login } = input;
    const { getConfigStrict } = await import('../config/configStore.js');
    const saved = await getConfigStrict<unknown>(bindingKey(key), null);
    const prior = validBinding(saved) ? saved : null;
    const canonical = prior?.revision === revision && prior.login === login ? prior.canonical : login;
    return { ...input, canonical, prior };
}

type Capture = { source: ClaudeUsageFile; advanced: boolean; receipt?: UsageRenewalReceipt };
const active = new AsyncLocalStorage<Capture>();

/** A receipt belongs to one exact measurement, including through a daemon-side refresh.
 * Never use a last-seen receipt from another request to establish continuity. */
export async function captureClaudeUsageRenewal<T>(source: ClaudeUsageFile, measure: () => Promise<T>) {
    const capture: Capture = { source, advanced: false };
    const result = await active.run(capture, measure);
    return { result, capture };
}

export function quotaRefreshPin(root: string): string | undefined {
    const current = active.getStore()?.source;
    return current?.root === path.resolve(root) ? current.digest : undefined;
}

export function noteQuotaRenewal(file: string, receipt?: UsageRenewalReceipt): void {
    const capture = active.getStore();
    if (!capture || path.resolve(file) !== path.join(capture.source.root, '.credentials.json')) return;
    capture.advanced = true;
    if (receipt?.before === capture.source.digest) capture.receipt = receipt;
}

/** Never link on account ID, mtime, a refresh status alone, or a staged recovery file.
 * Require both sides of the actual provider-backed replacement to match the
 * selected inputs and commit only against the revision and binding observed. */
export async function bindUsageRenewal(capture: Capture, current?: ClaudeUsageFile): Promise<boolean> {
    const { source, receipt } = capture;
    if (!receipt || !current || current.key !== source.key || current.revision !== source.revision
        || current.digest !== receipt.after || current.login !== receipt.login) return false;
    if (source.login === current.login) return true;
    const { getConfigWithClient } = await import('../config/configStore.js');
    const { db } = await import('../db/connection.js');
    const key = bindingKey(source.key);
    const value = JSON.stringify({ revision: source.revision, login: current.login, canonical: source.canonical });
    return db.transaction(async trx => {
        if (await getConfigWithClient(source.key, '', trx, true) !== source.revision) return false;
        const table = () => trx('system_configs');
        const previous = await table().where({ key }).first('value');
        if (previous?.value === value) return true; // Another reader verified the same rotation.
        if (!previous) {
            if (source.prior) return false;
            const rows = await table().insert({ key, value, created_at: trx.fn.now(), updated_at: trx.fn.now() })
                .onConflict('key').ignore().returning('key');
            return rows.length === 1;
        }
        if (previous.value !== JSON.stringify(source.prior)) return false;
        return await table().where({ key, value: previous.value }).update({ value, updated_at: trx.fn.now() }) === 1;
    });
}
