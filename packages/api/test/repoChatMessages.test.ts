import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';

process.env.NODE_ENV = 'test';
const directory = await mkdtemp(join(tmpdir(), 'propr-chat-save-'));
process.env.DB_FILENAME = join(directory, 'propr.sqlite');
const { closeConnection, db, runMigrations, getMessagesForRepository } = await import('@propr/core');
const { createRepoChatRoutes } = await import('../routes/repoChatRoutes.js');
const { saveMessages } = createRepoChatRoutes();

before(async () => { await runMigrations(); });
after(async () => {
  await closeConnection();
  await rm(directory, { recursive: true, force: true });
});

const repository = 'fixture/repo';
function message(id: string) {
  return { id, role: 'user', content: 'Example question', timestamp: 1700000000000 };
}

async function save(messages: unknown, repo: unknown = repository) {
  const request = { body: { repository: repo, messages }, user: { id: 'fixture-user' } } as Request;
  const response = {
    statusCode: 200, body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(value: unknown) { this.body = value; return this; },
  };
  await saveMessages(request, response as unknown as Response);
  return { status: response.statusCode, body: response.body };
}

test('all fields of each message are validated before the first database write', async () => {
  let queries = 0;
  const count = () => { queries++; };
  db.on('query', count);
  try {
    const valid = message('msg-validation');
    const invalid: Array<[unknown, string]> = [
      [null, 'messages[1]'],
      [[], 'messages[1]'],
      [{ ...valid, id: undefined }, 'messages[1].id'],
      [{ ...valid, id: '  ' }, 'messages[1].id'],
      [{ ...valid, role: 'system' }, 'messages[1].role'],
      [{ ...valid, content: 3 }, 'messages[1].content'],
      [{ ...valid, content: {} }, 'messages[1].content'],
      [{ ...valid, timestamp: undefined }, 'messages[1].timestamp'],
      [{ ...valid, timestamp: '2023-01-01' }, 'messages[1].timestamp'],
      [{ ...valid, timestamp: 8640000000000001 }, 'messages[1].timestamp'],
      [{ ...valid, timestamp: 1.5 }, 'messages[1].timestamp'],
      [{ ...valid, metadata: null }, 'messages[1].metadata'],
      [{ ...valid, metadata: { estimatedDurationMs: -1 } }, 'messages[1].metadata.estimatedDurationMs'],
      [{ ...valid, metadata: { actualDurationMs: 1.5 } }, 'messages[1].metadata.actualDurationMs'],
      [{ ...valid, metadata: { isHistoricalEstimate: 'false' } }, 'messages[1].metadata.isHistoricalEstimate'],
    ];
    for (const [bad, field] of invalid) {
      const result = await save([valid, bad]);
      assert.equal(result.status, 400);
      assert.ok((result.body as { error: string }).error.startsWith(field));
    }
    assert.equal((await save([valid], 'fixture')).status, 400);
    assert.equal((await save({})).status, 400);
    assert.equal(queries, 0);
  } finally { db.removeListener('query', count); }
  assert.deepEqual(await getMessagesForRepository(repository), []);
});

test('exact retries and the UI message pair preserve content, timestamp and boolean timing metadata', async () => {
  const user = message('msg_1700000000000_abcd');
  const assistant = { ...message('msg_1700000000001_efgh'), role: 'assistant', content: 'Example reply',
    timestamp: user.timestamp + 1, metadata: { estimatedDurationMs: 120, actualDurationMs: 0, isHistoricalEstimate: false } };
  const expected = { status: 200, body: { success: true, savedCount: 2 } };
  assert.equal((await save([user])).status, 200);
  assert.deepEqual(await save([user, assistant]), expected);
  assert.deepEqual(await save([user, assistant]), expected);
  const stored = await getMessagesForRepository(repository);
  assert.deepEqual(stored.map(({ metadata, ...rest }) => ({ ...rest, ...(metadata ? { metadata } : {}) })), [user, assistant]);
  assert.deepEqual(await save(stored), expected);
  for (const changed of [
    { ...assistant, role: 'user' },
    { ...assistant, metadata: { ...assistant.metadata, actualDurationMs: 1 } },
    { ...assistant, metadata: { ...assistant.metadata, isHistoricalEstimate: true } },
    { ...assistant, metadata: { estimatedDurationMs: 120, actualDurationMs: 0 } },
  ]) assert.equal((await save([changed])).status, 409);
  assert.deepEqual(await getMessagesForRepository(repository), stored);
  assert.deepEqual(await save([]), { status: 200, body: { success: true, savedCount: 0 } });
});

test('conflicting duplicate rolls back earlier new rows and never changes the original', async () => {
  const original = message('msg-conflict');
  assert.equal((await save([original])).status, 200);
  const before = await getMessagesForRepository(repository);
  const conflict = await save([message('msg-rollback'), { ...original, content: 'Different question' }]);
  assert.deepEqual(conflict, { status: 409, body: { error: 'Message ID already exists with different data' } });
  assert.deepEqual(await getMessagesForRepository(repository), before);
  const duplicate = message('msg-within-batch');
  assert.equal((await save([duplicate, { ...duplicate, timestamp: duplicate.timestamp + 1 }])).status, 409);
  assert.deepEqual(await getMessagesForRepository(repository), before);
  assert.equal((await save([duplicate, duplicate])).status, 200);
});

test('unexpected storage failure rolls back the batch and returns only a generic error', async () => {
  const before = await getMessagesForRepository(repository);
  // A local synthetic trigger simulates a failure on the second valid insert.
  await db.raw("CREATE TRIGGER fixture_chat_failure BEFORE INSERT ON repo_chat_messages WHEN NEW.message_id = 'msg-fail' BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END");
  try {
    assert.deepEqual(await save([message('msg-before-fail'), message('msg-fail')]),
      { status: 500, body: { error: 'Failed to save chat messages' } });
    assert.deepEqual(await getMessagesForRepository(repository), before);
  } finally {
    await db.raw('DROP TRIGGER fixture_chat_failure');
  }
});
