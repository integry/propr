import type { PluginContext, PluginJsonValue } from '@propr/shared';

/**
 * What app mode remembers in `ctx.state`:
 *
 * - `thread:<owner/repo>#<n>` (a pull request) and `thread:<owner/repo>!<n>`
 *   (an issue): `{ c: channel, t: thread ts, at }`, the Slack thread updates
 *   about it go to. An issue created from a mention maps to the mention's
 *   thread; its pull request then maps to the same thread. At most
 *   `MAX_THREADS` are kept; the oldest are forgotten first.
 * - `mentions:<0-3>`: the mentions handled, by `<channel>:<ts>` of the Slack
 *   message, so a retry of the same Slack event (or a second event for the same
 *   message) creates no second issue; see `mentionRecords.ts`.
 */

export interface ThreadRef { [key: string]: PluginJsonValue; c: string; t: string; at: number }
export const MAX_THREADS = 150;
const EVICT = 30;
const THREAD_PREFIX = 'thread:';
const KEY_LIMIT = 200;

const threadKey = (repository: string, number: number, kind: 'pull_request' | 'issue') =>
  `${THREAD_PREFIX}${repository.toLowerCase()}${kind === 'pull_request' ? '#' : '!'}${number}`;
const isThread = (value: unknown): value is ThreadRef =>
  !!value && typeof value === 'object' && typeof (value as ThreadRef).c === 'string' && typeof (value as ThreadRef).t === 'string';

/** The thread of the pull request, else of the issue; with the key it came from. */
export async function findThread(ctx: PluginContext, repository: string, prNumber: number | null, issueNumber: number | null): Promise<{ thread: ThreadRef; via: 'pull_request' | 'issue' } | null> {
  for (const [kind, number] of [['pull_request', prNumber], ['issue', issueNumber]] as const) {
    if (number === null) continue;
    const key = threadKey(repository, number, kind);
    if (key.length > KEY_LIMIT) continue;
    const value = await ctx.state.get(key);
    if (isThread(value)) return { thread: value, via: kind };
  }
  return null;
}

/** Remember the thread of a pull request or an issue, forgetting the oldest when there are too many. */
export async function rememberThread(ctx: PluginContext, repository: string, number: number, kind: 'pull_request' | 'issue', channel: string, ts: string): Promise<void> {
  const key = threadKey(repository, number, kind);
  if (key.length > KEY_LIMIT || !ts) return;
  const existing = await ctx.state.keys(THREAD_PREFIX);
  if (!existing.includes(key) && existing.length >= MAX_THREADS) {
    const aged = await Promise.all(existing.map(async k => ({ k, at: Number(((await ctx.state.get(k)) as ThreadRef | undefined)?.at ?? 0) })));
    aged.sort((a, b) => a.at - b.at);
    for (const { k } of aged.slice(0, EVICT)) await ctx.state.delete(k);
  }
  await ctx.state.set(key, { c: channel, t: ts, at: Date.now() });
}

export async function forgetThread(ctx: PluginContext, repository: string, number: number, kind: 'pull_request' | 'issue'): Promise<void> {
  const key = threadKey(repository, number, kind);
  if (key.length <= KEY_LIMIT) await ctx.state.delete(key);
}

/** Inverse of the server-written map. Mixed repositories or multiple PRs must never pick an arbitrary task. */
export async function linkedThreadTarget(ctx: PluginContext, repository: string, channel: string, ts: string) {
  const keys = await ctx.state.keys(THREAD_PREFIX);
  if (keys.length > MAX_THREADS) return null;
  const matches = (await Promise.all(keys.map(async key => {
    const ref = await ctx.state.get(key);
    return isThread(ref) && ref.c === channel && ref.t === ts ? key.slice(THREAD_PREFIX.length) : null;
  }))).filter((key): key is string => key !== null);
  const prs: number[] = [], issues: number[] = [];
  for (const key of matches) {
    const parsed = /^([^#!]+)([#!])([1-9][0-9]*)$/.exec(key);
    if (!parsed || parsed[1] !== repository.toLowerCase() || !Number.isSafeInteger(Number(parsed[3]))) return null;
    (parsed[2] === '#' ? prs : issues).push(Number(parsed[3]));
  }
  if (prs.length > 1 || issues.length > 1) return null;
  // One issue and one PR is normal: deliverAppNotification deliberately continues an issue's thread with its PR.
  if (prs.length) return { repository, kind: 'pull_request' as const, number: prs[0] };
  return issues.length ? { repository, kind: 'issue' as const, number: issues[0] } : null;
}
