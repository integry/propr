/**
 * The Claude login a run actually started with.
 *
 * A run's login failure belongs to the login it was handed, not to whatever
 * the store holds when the failure is noted: by then a re-login, a concurrent
 * run's write-back, or crash recovery may have stored another one. The
 * credential broker reports each Claude login it stages here, and the run that
 * staged it reads the fingerprint back when it notes its outcome.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { claudeTokenFingerprint } from '../../services/agentTankClaudeOAuthRefresh.js';

/**
 * A fingerprint of the Claude login in `.credentials.json` content: a hash of
 * its refresh token (its access token when it has none). Undefined when the
 * content holds no OAuth login. Never reveals credential material.
 */
export function claudeLoginFingerprint(content: Buffer | string | undefined | null): string | undefined {
    if (!content || content.length === 0) return undefined;
    try {
        const oauth = JSON.parse(content.toString())?.claudeAiOauth;
        const token = [oauth?.refreshToken, oauth?.accessToken]
            .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
        return token ? claudeTokenFingerprint(createHash, token.trim()) : undefined;
    } catch {
        return undefined;
    }
}

/** Logins staged in the current run, by resolved store root; undefined when none was staged from it. */
type StagedLogins = Map<string, string | undefined>;

const stagedLogins = new AsyncLocalStorage<StagedLogins>();

/**
 * Run `fn`, collecting the Claude logins staged for it. `initial` is what the
 * run starts with when nothing is staged (a run that mounts the store
 * directly reads it in place).
 */
export async function trackStagedClaudeLogins<T>(
    initial: ReadonlyMap<string, string | undefined>, fn: () => Promise<T>,
): Promise<{ result: T; logins: ReadonlyMap<string, string | undefined> }> {
    const logins: StagedLogins = new Map([...initial].map(([root, login]) => [path.resolve(root), login]));
    const result = await stagedLogins.run(logins, fn);
    return { result, logins };
}

/**
 * Report the `.credentials.json` content staged from a Claude store at
 * `root` (undefined when none was staged, e.g. an API-key run). A later
 * staging in the same run replaces an earlier one.
 */
export function noteStagedClaudeLogin(root: string, content: Buffer | undefined): void {
    stagedLogins.getStore()?.set(path.resolve(root), claudeLoginFingerprint(content));
}
