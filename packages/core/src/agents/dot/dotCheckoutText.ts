import { redactSecrets } from '../../utils/secretRedaction.js';
import { readDotCheckoutBlobs, readDotCheckoutTree, readDotNamedCheckoutEntries, type DotCheckoutTreeEntry } from './dotCheckoutArchive.js';

export const DOT_CHECKOUT_TEXT_LIMITS = Object.freeze({
    defaultPage: 32, maxPage: 64, maxCursor: 12_000, maxFileBytes: 128 * 1024,
    defaultSlice: 8 * 1024, minSlice: 4, maxSlice: 16 * 1024,
});

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const PROPR_CREDENTIAL = /\b(?:propr_(?:mcp|dot)_|prt_)[A-Za-z0-9_-]{30,}/;
const CREDENTIALED_URL = /\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@/i;
// eslint-disable-next-line no-control-regex -- Keep binary control bytes out of model-visible text, except ordinary line endings/tabs.
const BINARY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const EXTRA_CREDENTIAL_PATH = /(?:^|\/)(?:\.credentials(?:\.json)?|auth\.json|\.git[^/]*-credentials|hosts\.yml)(?:\/|$)/i;

function containsRecognizedCredential(text: string): boolean {
    return PRIVATE_KEY.test(text) || PROPR_CREDENTIAL.test(text) || CREDENTIALED_URL.test(text) || redactSecrets(text) !== text;
}

function permittedFile(entry: DotCheckoutTreeEntry): boolean {
    return entry.size <= DOT_CHECKOUT_TEXT_LIMITS.maxFileBytes &&
        !EXTRA_CREDENTIAL_PATH.test(entry.path) && !containsRecognizedCredential(entry.path);
}

/** Fail rather than returning a partial or redacted view of an ineligible blob. */
function readable(bytes: Buffer): boolean {
    try {
        const text = utf8.decode(bytes);
        return !BINARY_CONTROL.test(text) && !containsRecognizedCredential(text);
    } catch { return false; }
}

function within(value: number, min: number, max: number): boolean {
    return Number.isSafeInteger(value) && value >= min && value <= max;
}

export async function listDotCheckoutTextFiles(worktree: string, baseSha: string, signal: AbortSignal,
    { cursor = 0, limit = DOT_CHECKOUT_TEXT_LIMITS.defaultPage }: { cursor?: number; limit?: number } = {}) {
    if (!within(cursor, 0, DOT_CHECKOUT_TEXT_LIMITS.maxCursor) || !within(limit, 1, DOT_CHECKOUT_TEXT_LIMITS.maxPage)) {
        throw new Error('Invalid checkout page.');
    }
    const entries = await readDotCheckoutTree(worktree, baseSha, signal);
    if (cursor > entries.length) throw new Error('Invalid checkout page.');
    const end = Math.min(cursor + limit, entries.length);
    const candidates = entries.slice(cursor, end).filter(permittedFile);
    const contents = await readDotCheckoutBlobs(worktree, candidates, signal);
    const files = candidates.flatMap(({ path, size }, index) => {
        signal.throwIfAborted();
        return readable(contents[index]) ? [{ path, size }] : [];
    });
    return { baseSha, files, nextCursor: end < entries.length ? end : null };
}

function utf8Boundary(bytes: Buffer, offset: number): boolean {
    return offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80;
}

export async function readDotCheckoutTextFile(worktree: string, baseSha: string, signal: AbortSignal,
    { path, offset = 0, maxBytes = DOT_CHECKOUT_TEXT_LIMITS.defaultSlice }: { path: string; offset?: number; maxBytes?: number }) {
    if (!within(offset, 0, DOT_CHECKOUT_TEXT_LIMITS.maxFileBytes) ||
        !within(maxBytes, DOT_CHECKOUT_TEXT_LIMITS.minSlice, DOT_CHECKOUT_TEXT_LIMITS.maxSlice)) {
        throw new Error('Invalid checkout file range.');
    }
    const entries = await readDotCheckoutTree(worktree, baseSha, signal);
    // Never send the input path to Git, a filesystem command, or the network.
    const entry = entries.find(candidate => candidate.path === path);
    if (!entry || !permittedFile(entry) || offset > entry.size) throw new Error('Checkout file unavailable.');
    const [content] = await readDotCheckoutBlobs(worktree, [entry], signal);
    if (!utf8Boundary(content, offset) || !readable(content)) throw new Error('Checkout file unavailable.');
    let end = Math.min(offset + maxBytes, content.length);
    while (!utf8Boundary(content, end)) end--;
    signal.throwIfAborted();
    return { baseSha, path, offset, text: utf8.decode(content.subarray(offset, end)),
        size: content.length, nextOffset: end < content.length ? end : null };
}

/**
 * Return bounded, screened excerpts only for server-nominated tracked paths.
 * Internal preparation only: the caller must authorize the repository and pin
 * and fence handoff against cancellation or revocation; no worker paths here.
 */
export async function readDotNamedCheckoutExcerpts(worktree: string, baseSha: string, signal: AbortSignal, paths: readonly string[]) {
    const entries = (await readDotNamedCheckoutEntries(worktree, baseSha, signal, paths)).filter(permittedFile);
    const contents = await readDotCheckoutBlobs(worktree, entries, signal);
    const files = entries.flatMap(({ path, size }, index) => {
        signal.throwIfAborted();
        const content = contents[index];
        // Inspect the entire eligible blob, including text outside the excerpt.
        if (!readable(content)) return [];
        let end = Math.min(content.length, DOT_CHECKOUT_TEXT_LIMITS.defaultSlice);
        while (!utf8Boundary(content, end)) end--;
        return [{ path, text: utf8.decode(content.subarray(0, end)), truncated: size > end }];
    });
    signal.throwIfAborted();
    return { baseSha, files };
}
