import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { TestContext } from 'node:test';
import type { RunPluginHandlerOptions } from '../../src/plugins/pluginHandlerRunner.js';
import { PluginWebhookReceiver } from '../../src/plugins/pluginWebhookReceiver.js';
import { PluginWebhookRunner } from '../../src/plugins/pluginWebhookRunner.js';
import { pluginWebhookEndpoints } from '../../src/plugins/pluginWebhooks.js';
import type { pluginHandlerFixture } from './pluginHandlerFixture.js';

type Fixture = Awaited<ReturnType<typeof pluginHandlerFixture>>;
export async function assertSignedTrackerCommands(t: TestContext, s: { f: Fixture; runOptions: RunPluginHandlerOptions }, options: {
  provider: 'jira' | 'linear'; secret: string; receivedAt: number;
  label: { body: string; headers: IncomingHttpHeaders };
  comment(now: number, ordinal: number, text: string): unknown;
  headers(signature: string, delivery: string): IncomingHttpHeaders;
  replies(): string[];
}) {
  let now = options.receivedAt;
  const runner = new PluginWebhookRunner({ ...s.runOptions, now: () => now, timeoutMs: 5000, retryDelaysMs: [5], persistRetryMs: [5] });
  t.after(() => runner.stop());
  const receiver = new PluginWebhookReceiver({ database: s.f.database, runner, catalog: s.f.options.catalog,
    handlers: s.runOptions.handlers, environment: s.f.options.environment, now: () => now });
  const { webhooks } = await pluginWebhookEndpoints(s.f.database, options.provider, { manifest: s.f.manifest, origin: 'https://propr.example.com' });
  const key = webhooks[0].path.split('/')[3];
  const send = async (body: string, headers: IncomingHttpHeaders) => {
    const result = await receiver.receive({ key, name: 'issues', headers, body: Buffer.from(body) });
    await runner.idle();
    return result.status;
  };
  assert.equal(await send(options.label.body, options.label.headers), 202);
  assert.equal(s.f.calls.filter(c => c.operation === 'createIssue').length, 1, 'signed label creates original mapping');
  now = Date.now();
  for (const [i, command] of ['@ProPR status', '@ProPR Please add a mobile test'].entries()) {
    const body = JSON.stringify(options.comment(now, i, command));
    const signature = createHmac('sha256', options.secret).update(body).digest('hex');
    assert.equal(await send(body, options.headers('0'.repeat(64), randomUUID())), 401);
    const previous = options.replies().length;
    assert.equal(await send(body, options.headers(signature, randomUUID())), 202);
    assert.equal(options.replies().length, previous + 1, 'the scoped command posted one provider response');
    assert.match(options.replies().at(-1)!, i ? /Instructions recorded for the linked work/ : /Linked work is in progress/);
    assert.equal(await send(body, options.headers(signature, randomUUID())), 202, 'same signed comment under a new delivery ID');
    assert.equal(options.replies().length, previous + 1, 'replayed comment does not post again');
  }
  const target = { repository: 'owner/allowed', kind: 'issue', number: 11 };
  assert.deepEqual(s.f.calls.filter(c => c.operation === 'getLinkedWork').map(c => c.args), [[target]]);
  const followups = s.f.calls.filter(c => c.operation === 'followUpLinkedWork');
  assert.equal(followups.length, 1);
  assert.deepEqual((followups[0].args[0] as { target: unknown }).target, target);
  assert.equal((followups[0].args[0] as { body: string }).body, 'Please add a mobile test');
  assert.equal(s.f.calls.filter(c => c.operation === 'createIssue').length, 1, 'follow-up did not open a second issue');
}

/** One isolated signed provider event, with a fixture API already showing the trigger label.
 * This is intentionally not an unsigned handler unit test: omission must be
 * rejected even after webhook authentication succeeds. */
export async function assertSignedTrackerIntake(t: TestContext, s: { f: Fixture; runOptions: RunPluginHandlerOptions }, options: {
  provider: 'jira' | 'linear'; secret: string; receivedAt: number; payload: unknown;
  headers(signature: string, delivery: string): IncomingHttpHeaders; expected: boolean;
}) {
  const now = options.receivedAt;
  const runner = new PluginWebhookRunner({ ...s.runOptions, now: () => now, timeoutMs: 5000, retryDelaysMs: [5] });
  t.after(() => runner.stop());
  const receiver = new PluginWebhookReceiver({ database: s.f.database, runner, catalog: s.f.options.catalog,
    handlers: s.runOptions.handlers, environment: s.f.options.environment, now: () => now });
  const { webhooks } = await pluginWebhookEndpoints(s.f.database, options.provider, { manifest: s.f.manifest, origin: 'https://propr.example.com' });
  const body = JSON.stringify(options.payload);
  const signature = createHmac('sha256', options.secret).update(body).digest('hex');
  assert.equal((await receiver.receive({ key: webhooks[0].path.split('/')[3], name: 'issues', headers: options.headers(signature, randomUUID()), body: Buffer.from(body) })).status, 202);
  await runner.idle();
  assert.equal(s.f.calls.filter(c => c.operation === 'createIssue').length, Number(options.expected));
}
