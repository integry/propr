import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginPermission } from '@propr/shared';
export type Options = { beforeFollowup?: () => Promise<void>; beforeStatus?: () => void; moved?: () => boolean; changedAudience?: () => boolean; grant?: 'none' | 'status' | 'followup' | 'both'; permissions?: PluginPermission[]; mapped?: boolean; linked?: boolean; repositories?: string[]; active?: 'active' | 'ambiguous' };
export function assertTrackerComments(name: string, setup: (options?: Options) => {
  fire(payload: unknown, delivery?: number): Promise<unknown>; calls: {operation:string;args:unknown[]}[]; acks:string[]; seen:Set<string>; requests:unknown[];
}, event: (text?: string) => unknown) {
  test(`${name}: an authorized ticket comment reads only its linked issue, posts safe status once, and never opens anything`, async () => {
    const k = setup({ grant: 'status' });
    const e = event('@ProPR status');
    await k.fire(e); await k.fire(e, 2);
    assert.ok(k.calls.every(c => c.operation === 'getLinkedWork'));
    assert.deepEqual(k.calls[0].args, ['example/service', 'issue', 37]);
    assert.equal(k.acks.length, 1); assert.match(k.acks[0], /in progress/);
  });
  test(`${name}: one stable follow-up on duplicate deliveries, separate from status access`, async () => {
    const k = setup({ grant: 'followup' });
    const e = event('@ProPR Also check mobile');
    const concurrent = await Promise.allSettled([k.fire(e, 1), k.fire(e, 2)]);
    assert.ok(concurrent.some(r => r.status === 'fulfilled'));
    for (const r of concurrent) if (r.status === 'rejected') assert.match(String(r.reason), /Another delivery is processing/);
    await k.fire(e, 3); // A conflicting delivery can now retry safely.
    assert.ok(k.calls.every(c => c.operation === 'followUpLinkedWork'));
    assert.deepEqual(k.calls[0].args.slice(0, 4), ['example/service', 'issue', 37, 'Also check mobile']);
    assert.equal(k.calls.length, 1); assert.equal(k.seen.size, 1); assert.equal(k.acks.length, 1); assert.match(k.acks[0], /queued/i);
    assert.doesNotMatch(k.acks[0], /mobile/);
  });
  test(`${name}: another delivery cannot query a provisional backend result while the first follow-up is still dispatching`, async () => {
    let entered!: () => void, release!: () => void;
    const pending = new Promise<void>(r => { entered = r; }), wait = new Promise<void>(r => { release = r; });
    const k = setup({ beforeFollowup: async () => { entered(); await wait; } });
    const e = event('@ProPR Check the mobile flow');
    const first = k.fire(e, 1);
    try {
      await pending;
      await assert.rejects(() => k.fire(e, 2), /Another delivery is processing/);
      assert.equal(k.calls.length, 1); assert.equal(k.acks.length, 0);
    } finally { release(); await first; }
    await k.fire(e, 3);
    assert.equal(k.calls.length, 1); assert.equal(k.acks.length, 1); assert.match(k.acks[0], /queued/i);
  });
  test(`${name}: rechecks the ticket audience after the status read and suppresses a stale reply`, async () => {
    let moved = false;
    const k = setup({ beforeStatus: () => { moved = true; }, moved: () => moved });
    const e = event('@ProPR status');
    await k.fire(e); await k.fire(e, 2);
    assert.ok(moved);
    assert.equal(k.calls.length, 1); assert.equal(k.acks.length, 0);
  });
  test(`${name}: even another provider audience mapped to the same repository cannot receive a stale reply`, async () => {
    let moved = false;
    const k = setup({ beforeStatus: () => { moved = true; }, changedAudience: () => moved });
    const e = event('@ProPR status');
    await k.fire(e); await k.fire(e, 2);
    assert.ok(moved);
    assert.equal(k.calls.length, 1); assert.equal(k.acks.length, 0);
  });
  test(`${name}: a move during receipt admission fails closed before dispatching follow-up instructions`, async () => {
    let reads = 0;
    const k = setup({ changedAudience: () => ++reads > 1 });
    const e = event('@ProPR Check mobile');
    await k.fire(e); await k.fire(e, 2);
    assert.ok(reads >= 2); assert.equal(k.calls.length, 0); assert.equal(k.acks.length, 0);
  });
  test(`${name}: independent per-action grants and no dangerous alternate commands`, async () => {
    for (const [grant, input] of [['status', '@ProPR Add a regression test'], ['followup', '@ProPR status'], ['both', '@ProPR /deploy main']] as const) {
      const k = setup({ grant });
      await k.fire(event(input));
      assert.equal(k.calls.length, 0); assert.equal(k.acks.length, 1); assert.doesNotMatch(k.acks[0], /regression|main/);
    }
  });
  test(`${name}: default-off, unlinked, revoked repository, changed mapping, normal discussion and quote stay inert`, async () => {
    for (const o of [{ grant: 'none' }, { linked: false }, { repositories: [] }, { mapped: false }] as const) {
      const k = setup({ ...o, repositories: 'repositories' in o ? [...o.repositories] : undefined });
      await k.fire(event('@ProPR Add a test')); assert.equal(k.calls.length, 0); assert.equal(k.acks.length, 0);
    }
    const k = setup();
    for (const text of ['Ordinary discussion', '> @ProPR status', 'FYI @ProPR status', '`@ProPR status`']) await k.fire(event(text));
    assert.equal(k.calls.length, 0); assert.equal(k.requests.length, 0);
  });
  test(`${name}: ambiguous backend or unapproved installation permission neither starts nor leaks work`, async () => {
    const k = setup({ active: 'ambiguous' });
    await k.fire(event()); assert.match(k.acks[0], /More than one/); assert.equal(k.seen.size, 0);
    const old = setup({ permissions: ['issues.read', 'issues.create', 'events.read', 'pull_requests.read'] });
    await old.fire(event('@ProPR Also check mobile')); assert.equal(old.calls.length, 0); assert.equal(old.seen.size, 0);
  });
}
