import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

interface Binding {
    revision: string; login: string; canonical: string;
    transition?: { from: string; before: string; after: string };
}
const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const loginFingerprint = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
function validBinding(value: unknown): value is Binding {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as Partial<Binding>;
    const transition = candidate.transition;
    return typeof candidate.revision === 'string' && loginFingerprint(candidate.login) && loginFingerprint(candidate.canonical)
        && (transition === undefined || (!!transition && loginFingerprint(transition.from) && digest(transition.before) && digest(transition.after)));
}

export interface ClaudeUsageFile extends Binding {
    root: string; key: string; digest: string; prior: Binding | null;
}
export interface UsageRenewalReceipt { before: string; after: string; login: string }

export function validUsageRenewalReceipt(receipt: UsageRenewalReceipt | undefined): boolean {
    return !!receipt && digest(receipt.before) && digest(receipt.after)
        && loginFingerprint(receipt.login);
}

const bindingKey = (key: string) => key + ':claude-renewal';

/** One durable row per store, never a chain of credentials. Its absence is
 * exactly the pre-renewal scope. Only our own verified write can create it. */
export async function claudeUsageFile(input: Omit<ClaudeUsageFile, 'canonical' | 'prior'>): Promise<ClaudeUsageFile> {
    const { key, revision, login, digest } = input;
    const { getConfigStrict } = await import('../config/configStore.js');
    const saved = await getConfigStrict<unknown>(bindingKey(key), null);
    const prior = validBinding(saved) ? saved : null;
    const transition = prior?.transition;
    const matchesLogin = transition
        ? (prior?.login === login && transition.after === digest) || (transition.from === login && transition.before === digest)
        : prior?.login === login;
    const canonical = prior?.revision === revision && matchesLogin ? prior.canonical : login;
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

/** Record the exact two sides before the atomic rename in the managed runtime.
 * Other processes can continue to use the same lease while it is in flight.
 * If the replacement fails, only the previously verified bytes still match. */
function renewalSource(file: string, receipt: UsageRenewalReceipt): ClaudeUsageFile | undefined {
    const source = active.getStore()?.source;
    if (source && path.resolve(file) === path.join(source.root, '.credentials.json')
        && receipt.before === source.digest && validUsageRenewalReceipt(receipt)) return source;
}

export async function stageQuotaRenewal(file: string, receipt: UsageRenewalReceipt, mayBind?: () => boolean): Promise<boolean> {
    const source = renewalSource(file, receipt);
    if (!source || mayBind?.() === false) return false;
    // Access-only renewal needs no transition when a stable binding already names the active login.
    if (source.login === receipt.login && !source.prior?.transition) return true;
    return writeBinding(source, { revision: source.revision, login: receipt.login, canonical: source.canonical,
        transition: { from: source.login, before: receipt.before, after: receipt.after } }, mayBind);
}

/** A checkpoint alone allows authentication recovery, not history inheritance.
 * Explicitly resume a prior trusted transition only for the same pinned login. */
export async function resumeQuotaRenewal(file: string, receipt: UsageRenewalReceipt): Promise<boolean> {
    const source = renewalSource(file, receipt);
    if (!source) return false;
    if (source.login === receipt.login && !source.prior?.transition) return true;
    const staged = await claudeUsageFile(source);
    const previous = staged.prior;
    return previous?.revision === source.revision && previous.login === receipt.login
        && staged.canonical === source.canonical && previous.transition?.from === source.login
        && previous.transition?.before === receipt.before && previous.transition.after === receipt.after;
}

/** Never link on account ID, mtime, a refresh status alone, or a staged recovery file. */
export async function bindUsageRenewal(capture: Capture, current?: ClaudeUsageFile): Promise<boolean> {
    const { source, receipt } = capture;
    if (!receipt || !current || current.key !== source.key || current.revision !== source.revision
        || current.digest !== receipt.after || current.login !== receipt.login) return false;
    const transition = current.prior?.transition;
    const stagedHere = transition?.before === source.digest && transition.from === source.login
        && transition.after === current.digest && current.canonical === source.canonical;
    if (source.login === current.login && !stagedHere) return true;
    return writeBinding(stagedHere ? current : source, { revision: source.revision, login: current.login, canonical: source.canonical });
}

async function writeBinding(source: ClaudeUsageFile, binding: Binding, mayBind?: () => boolean): Promise<boolean> {
    const { getConfigWithClient } = await import('../config/configStore.js');
    const { db } = await import('../db/connection.js');
    const key = bindingKey(source.key);
    const value = JSON.stringify(binding);
    if (mayBind?.() === false) return false;
    return db.transaction(async trx => {
        if (mayBind?.() === false || await getConfigWithClient(source.key, '', trx, true) !== source.revision) return false;
        const table = () => trx('system_configs');
        const previous = await table().where({ key }).first('value');
        // A pool or statement wait can outlive an auth-only fallback. Do not
        // link its history when that former caller can no longer trust a bind.
        if (mayBind?.() === false) return false;
        if (previous?.value === value) return true; // Another reader verified the same rotation.
        const written = !previous
            ? !source.prior && (await table().insert({ key, value, created_at: trx.fn.now(), updated_at: trx.fn.now() })
                .onConflict('key').ignore().returning('key')).length === 1
            : previous.value === JSON.stringify(source.prior)
                && await table().where({ key, value: previous.value }).update({ value, updated_at: trx.fn.now() }) === 1;
        if (written && mayBind?.() === false) throw new Error('Mounted quota renewal binding expired before commit');
        return written;
    });
}
