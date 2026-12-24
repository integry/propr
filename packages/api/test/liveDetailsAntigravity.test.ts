import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.GH_APP_ID = process.env.GH_APP_ID || '1';
process.env.GH_PRIVATE_KEY_PATH = process.env.GH_PRIVATE_KEY_PATH || '/tmp/missing-key.pem';
process.env.GH_INSTALLATION_ID = process.env.GH_INSTALLATION_ID || '1';

const { detectStoredOutputFormat } = await import('../routes/liveDetailsStoredOutputFormat.js');

after(async () => {
  const { db } = await import('@propr/core');
  await db.destroy();
});

test('stored output detection recognizes Antigravity stream JSON', () => {
  const output = [
    JSON.stringify({ type: 'init', timestamp: '2026-06-05T13:00:00.000Z', session_id: 'session-1', model: 'antigravity-gemini-3-pro-preview' }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'done', timestamp: '2026-06-05T13:00:01.000Z' }),
    JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 10, output_tokens: 2 }, timestamp: '2026-06-05T13:00:02.000Z' })
  ].join('\n');

  assert.equal(detectStoredOutputFormat(output), 'antigravity');
});

test('stored output probes do not log Codex startup lines or quote malformed records', async t => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const { logger } = await import('@propr/core');
  const debug = t.mock.method(logger, 'debug', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  const startup = 'Codex config: PRIVATE_EXAMPLE\n[config] ignore';
  const plan = JSON.stringify({
    method: 'turn/plan/updated', params: { plan: [{ step: 'Verify', status: 'inProgress' }] },
    emittedAtMs: Date.parse('2026-06-05T13:00:00Z'),
  });

  for (let poll = 0; poll < 2; poll++) {
    assert.equal(parseStoredOutputContent(startup).rawFallback?.events[0].content, startup);
    const stored = parseStoredOutputContent(`${startup}\n${plan}`);
    assert.equal(stored.format, 'codex');
    assert.equal(stored.parsed?.currentTask, 'Verify');
  }
  assert.equal(debug.mock.callCount(), 0);

  parseStoredOutputContent(`${startup}\n{private-fragment\n{another-fragment`);
  assert.deepEqual(debug.mock.calls.map(call => call.arguments), [['[live-details] Skipping malformed transcript record']]);
  assert.equal(warn.mock.callCount(), 0);
});

test('stored output detection keeps Codex message JSONL classified as Codex', () => {
  const output = [
    JSON.stringify({ type: 'message', role: 'assistant', content: 'Codex says hi' })
  ].join('\n');

  assert.equal(detectStoredOutputFormat(output), 'codex');
});

test('stored output detection keeps Codex result JSONL classified as Codex', () => {
  const output = [
    JSON.stringify({ type: 'result', result: 'Success', status: 'success' })
  ].join('\n');

  assert.equal(detectStoredOutputFormat(output), 'codex');
});

test('stored output detection keeps Codex tool result JSONL classified as Codex', () => {
  const output = [
    JSON.stringify({ type: 'tool_result', result: 'package.json contents', timestamp: '2026-06-05T13:00:02.000Z' })
  ].join('\n');

  assert.equal(detectStoredOutputFormat(output), 'codex');
});

test('stored output detection does not treat generic init JSONL as Antigravity', () => {
  const output = [
    JSON.stringify({ type: 'init', timestamp: '2026-06-05T13:00:00.000Z' })
  ].join('\n');

  assert.equal(detectStoredOutputFormat(output), 'unknown');
});

test('stored output detection recognizes Antigravity JSONL from result stats when init is missing', () => {
  const output = [
    JSON.stringify({ type: 'message', role: 'assistant', content: 'done', timestamp: '2026-06-05T13:00:01.000Z' }),
    JSON.stringify({ type: 'tool_result', result: 'package.json contents', timestamp: '2026-06-05T13:00:02.000Z' }),
    JSON.stringify({ type: 'result', model: 'gemini-3-pro-preview', status: 'success', stats: { input_tokens: 10, output_tokens: 2 }, timestamp: '2026-06-05T13:00:03.000Z' })
  ].join('\n');

  assert.equal(detectStoredOutputFormat(output), 'antigravity');
});

test('stored output detection keeps generic result token stats classified as Codex', () => {
  const output = [
    JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 10, output_tokens: 2 }, timestamp: '2026-06-05T13:00:03.000Z' })
  ].join('\n');

  assert.equal(detectStoredOutputFormat(output), 'codex');
});

test('stored output detection recognizes truncated Antigravity result JSON', () => {
  const output = JSON.stringify({
    type: 'result',
    model: 'gemini-3-pro-preview',
    status: 'success',
    stats: { input_tokens: 10, output_tokens: 2 },
    timestamp: '2026-06-05T13:00:02.000Z'
  });

  assert.equal(detectStoredOutputFormat(output), 'antigravity');
});

test('stored output detection recognizes Antigravity message JSON with model metadata', () => {
  const output = JSON.stringify({
    type: 'message',
    role: 'assistant',
    content: 'done',
    model: 'antigravity-gemini-3-pro-preview',
    timestamp: '2026-06-05T13:00:01.000Z'
  });

  assert.equal(detectStoredOutputFormat(output), 'antigravity');
});

test('stored output parsing renders only Antigravity analysis events through live details', async () => {
  process.env.GH_APP_ID = process.env.GH_APP_ID || '1';
  process.env.GH_PRIVATE_KEY_PATH = process.env.GH_PRIVATE_KEY_PATH || '/tmp/missing-key.pem';
  process.env.GH_INSTALLATION_ID = process.env.GH_INSTALLATION_ID || '1';
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const output = [
    JSON.stringify({ type: 'init', timestamp: '2026-06-05T13:00:00.000Z', session_id: 'session-1', model: 'antigravity-gemini-3-pro-preview' }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'I will inspect the repo.', timestamp: '2026-06-05T13:00:01.000Z' }),
    JSON.stringify({ type: 'tool_result', result: 'package.json contents', timestamp: '2026-06-05T13:00:02.000Z' }),
    JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 10, output_tokens: 2 }, timestamp: '2026-06-05T13:00:03.000Z' })
  ].join('\n');

  const parsed = parseStoredOutputContent(output);

  assert.equal(parsed.format, 'antigravity');
  assert.deepEqual(parsed.parsed?.events, [
    { type: 'thought', content: 'I will inspect the repo.', timestamp: '2026-06-05T13:00:01.000Z' }
  ]);
  assert.deepEqual(parsed.parsed?.tokenUsage, {
    input_tokens: 10,
    output_tokens: 2,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0
  });
});

test('Antigravity 1.1.12 stream text remains visible through live details', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const output = fs.readFileSync(new URL('../../core/test/fixtures/antigravity-stream-1.1.12.jsonl', import.meta.url), 'utf8');

  const parsed = parseStoredOutputContent(output);

  assert.equal(parsed.format, 'antigravity');
  assert.deepEqual(parsed.parsed?.events.map(event => ({ type: event.type, content: event.content })), [
    { type: 'thought', content: 'STREAM_OK\n' }
  ]);
  assert.deepEqual(parsed.parsed?.tokenUsage, {
    input_tokens: 15050,
    output_tokens: 33,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0
  });
});

test('an Antigravity goal stream with only its init envelope is marked as awaiting narration', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const [init] = fs.readFileSync(new URL('../../core/test/fixtures/antigravity-stream-1.1.12.jsonl', import.meta.url), 'utf8').split('\n');

  const parsed = parseStoredOutputContent(`${init}\n`);

  assert.equal(parsed.format, 'antigravity');
  assert.equal(parsed.parsed, null);
  // Live projections hide it; a finished task that died here keeps its raw output.
  assert.equal(parsed.awaitingNarration, true);
  assert.ok(parsed.rawFallback);
});

test('a live Antigravity goal awaiting narration projects nothing, and raw output once it is finished', async () => {
  const { projectTaskLiveDetails } = await import('../routes/liveDetailsRoutes.js');
  const { withLiveOutputReads } = await import('./liveOutputRedisFake.js');
  const { createActivityDatabase } = await import('./fixtures/mcpAgentActivity.js');
  const db = await createActivityDatabase();
  const [init] = fs.readFileSync(new URL('../../core/test/fixtures/antigravity-stream-1.1.12.jsonl', import.meta.url), 'utf8').split('\n');
  const project = async (state: string) => {
    const redisClient = withLiveOutputReads({
      get: async (key: string) => key === 'agent:output:goal-task'
        ? `${init}\n`
        : key === 'worker:state:goal-task' ? JSON.stringify({ history: [{ state }] }) : null,
    });
    return projectTaskLiveDetails(redisClient as never, db, 'goal-task');
  };

  try {
    assert.equal(await project('claude_execution'), null);
    assert.equal((await project('failed'))?.events[0]?.rawFallback, true);
    // The persisted goal records fall back the same way once Redis has nothing.
    await db('task_history').insert({ task_id: 'goal-task', state: 'claude_execution', timestamp: '2026-10-01T00:00:00.000Z',
      metadata: JSON.stringify({ goalOutputRecords: [init] }) });
    const empty = withLiveOutputReads({ get: async () => null });
    assert.equal(await projectTaskLiveDetails(empty as never, db, 'goal-task'), null);
  } finally {
    await db.destroy();
  }
});

test('Antigravity terminal errors without narration keep their raw fallback', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const output = [
    JSON.stringify({ event: 'init', conversation_id: 'agy-goal', init: { model: 'gemini-3.8-flash-medium' } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'agy-goal', status: 'ERROR', response: '' } }),
  ].join('\n');

  const parsed = parseStoredOutputContent(output);

  assert.equal(parsed.parsed, null);
  assert.ok(parsed.rawFallback);
});

test('a native goal stream renders narration from every resumed invocation of its conversation', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const init = JSON.stringify({ event: 'init', conversation_id: 'agy-goal', init: { model: 'gemini-3.8-flash-medium' } });
  const step = (index: number, text: string, input: number) => JSON.stringify({ event: 'step_update', step_update: {
    conversation_id: 'agy-goal', step_index: index, state: 'DONE', step_type: 'agent_response', text_delta: text,
    usage: { input_tokens: input, output_tokens: 1 },
  } });
  // result.usage is cumulative over the conversation; step usage is per call.
  const result = (input: number) => JSON.stringify({ event: 'result', result: {
    conversation_id: 'agy-goal', status: 'ERROR', response: '', num_turns: 1, usage: { input_tokens: input, output_tokens: 1 },
  } });
  const output = [
    'entrypoint banner', init, step(1, 'Adding subtract.', 100), result(100),
    init, step(3, 'Applying the operator correction.', 40), JSON.stringify({ event: 'result', result: {
      conversation_id: 'agy-goal', status: 'SUCCESS', response: 'Applying the operator correction.', num_turns: 2, usage: { input_tokens: 140, output_tokens: 2 },
    } }),
  ].join('\n');

  const parsed = parseStoredOutputContent(output);

  assert.equal(parsed.format, 'antigravity');
  assert.deepEqual(parsed.parsed?.events.map(event => event.content), ['Adding subtract.', 'Applying the operator correction.']);
  assert.equal(parsed.parsed?.tokenUsage?.input_tokens, 140);
});

test('a single resumed Antigravity invocation reports its own step usage, not the cumulative result', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const output = [
    JSON.stringify({ event: 'init', conversation_id: 'agy-goal', init: { model: 'gemini-3.8-flash-medium' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-goal', step_index: 7, state: 'DONE',
      step_type: 'agent_response', text_delta: 'Resumed.', usage: { input_tokens: 40, output_tokens: 1 } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'agy-goal', status: 'SUCCESS', response: 'Resumed.',
      num_turns: 3, usage: { input_tokens: 140, output_tokens: 3 } } }),
  ].join('\n');

  assert.equal(parseStoredOutputContent(output).parsed?.tokenUsage?.input_tokens, 40);
});

test('stored output detection and live-details rendering consume Antigravity stream arrays', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const output = JSON.stringify([
    { event: 'init', conversation_id: 'conversation-array', init: { model: 'gemini-3.8-flash-medium' } },
    { event: 'step_update', step_update: { conversation_id: 'conversation-array', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'ARRAY_OK\n', usage: { input_tokens: 12, output_tokens: 3 } } },
    { event: 'result', result: { conversation_id: 'conversation-array', status: 'SUCCESS', response: 'ARRAY_OK\n', usage: { input_tokens: 12, output_tokens: 3 } } },
  ]);

  assert.equal(detectStoredOutputFormat(output), 'antigravity');
  const parsed = parseStoredOutputContent(output);

  assert.equal(parsed.format, 'antigravity');
  assert.deepEqual(parsed.parsed?.events.map(event => ({ type: event.type, content: event.content })), [
    { type: 'thought', content: 'ARRAY_OK\n' }
  ]);
  assert.deepEqual(parsed.parsed?.tokenUsage, {
    input_tokens: 12,
    output_tokens: 3,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0
  });
});

test('Antigravity cache-only stream usage remains visible through live details', async () => {
  const { parseAntigravityOutputToConversationResult } = await import('../routes/liveDetailsOutputParsers.js');
  const output = JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conversation-cache-only',
      status: 'SUCCESS',
      usage: { cache_read_tokens: 321 }
    }
  });

  const parsed = parseAntigravityOutputToConversationResult(output);

  assert.deepEqual(parsed?.tokenUsage, {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 321
  });
});

test('stored output parsing filters Antigravity transcript tool items', async () => {
  process.env.GH_APP_ID = process.env.GH_APP_ID || '1';
  process.env.GH_PRIVATE_KEY_PATH = process.env.GH_PRIVATE_KEY_PATH || '/tmp/missing-key.pem';
  process.env.GH_INSTALLATION_ID = process.env.GH_INSTALLATION_ID || '1';
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const output = [
    JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-06-09T10:37:04Z', content: 'I will inspect the repo.' }),
    JSON.stringify({ step_index: 3, source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', created_at: '2026-06-09T10:37:05Z', content: 'Created At: 2026-06-09T10:37:05Z\npackage contents' }),
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'CODE_ACTION', status: 'DONE', created_at: '2026-06-09T10:37:06Z', content: '[diff_block_start]\n+change' })
  ].join('\n');

  const parsed = parseStoredOutputContent(output);

  assert.equal(parsed.format, 'antigravity');
  assert.deepEqual(parsed.parsed?.events, [
    { type: 'thought', content: 'I will inspect the repo.', timestamp: '2026-06-09T10:37:04Z' }
  ]);
});

test('Claude-format Antigravity conversation files render only planner analysis', async () => {
  const { parseClaudeOutputToConversationResult } = await import('../routes/liveDetailsCodexParser.js');
  const output = [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-09T10:37:04Z',
      message: { content: [{ type: 'text', text: 'I will inspect the repo.' }] },
      antigravity: { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 2 }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-09T10:37:05Z',
      message: { content: [{ type: 'text', text: 'Created At: 2026-06-09T10:37:05Z\npackage contents' }] },
      antigravity: { source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', step_index: 3 }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-09T10:37:06Z',
      message: { content: [{ type: 'text', text: '[diff_block_start]\n+change' }] },
      antigravity: { source: 'MODEL', type: 'CODE_ACTION', status: 'DONE', step_index: 4 }
    })
  ].join('\n');

  const parsed = parseClaudeOutputToConversationResult(output);

  assert.deepEqual(parsed.events, [
    { type: 'thought', content: 'I will inspect the repo.', timestamp: '2026-06-09T10:37:04Z' }
  ]);
});

test('execution detail fallback filters Antigravity transcript tool rows', async () => {
  const { parseExecutionDetailsRows } = await import('../routes/liveDetailsExecutionParser.js');
  const rows = [
    {
      event_type: 'PLANNER_RESPONSE',
      event_timestamp: '2026-06-09T10:37:04Z',
      content: 'I will inspect the repo.',
      is_error: false,
      tool_name: null,
      tool_input: null,
      metadata: JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'I will inspect the repo.' })
    },
    {
      event_type: 'VIEW_FILE',
      event_timestamp: '2026-06-09T10:37:05Z',
      content: 'Created At: 2026-06-09T10:37:05Z\npackage contents',
      is_error: false,
      tool_name: null,
      tool_input: null,
      metadata: JSON.stringify({ step_index: 3, source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', content: 'Created At: 2026-06-09T10:37:05Z\npackage contents' })
    }
  ];

  const parsed = parseExecutionDetailsRows(rows);

  assert.deepEqual(parsed.events, [
    { type: 'thought', content: 'I will inspect the repo.', timestamp: '2026-06-09T10:37:04Z' }
  ]);
});

test('execution detail rows persisted as raw agy stream envelopes render as text', async () => {
  const { parseExecutionDetailsRows } = await import('../routes/liveDetailsExecutionParser.js');
  // Antigravity goal attempts used to persist their trace as raw stream-json envelopes.
  const envelope = (value: Record<string, unknown>, timestamp: string) => {
    const raw = JSON.stringify(value);
    return { event_type: 'unknown', event_timestamp: timestamp, content: raw, is_error: false, tool_name: null, tool_input: null, metadata: raw };
  };
  const rows = [
    envelope({ event: 'init', conversation_id: 'agy', init: { model: 'gemini' } }, '2026-12-11T10:00:00Z'),
    envelope({ event: 'result', result: { conversation_id: 'agy', status: 'ERROR', response: 'Step 1 is complete.', error: 'interrupted' } }, '2026-12-11T10:00:01Z'),
    envelope({ event: 'step_update', step_update: { conversation_id: 'agy', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'Step 2 is complete.' } }, '2026-12-11T10:00:02Z'),
    envelope({ event: 'step_update', step_update: { conversation_id: 'agy', step_index: 3, state: 'DONE', step_type: 'user_input' } }, '2026-12-11T10:00:03Z'),
  ];

  const parsed = parseExecutionDetailsRows(rows);

  assert.deepEqual(parsed.events, [
    { type: 'thought', content: 'Step 1 is complete.', timestamp: '2026-12-11T10:00:01Z' },
    { type: 'thought', content: 'Step 2 is complete.', timestamp: '2026-12-11T10:00:02Z' },
  ]);
});

test('only typed lifecycle envelopes are consumed: authored JSON, tool results and unknown fields survive', async () => {
  const { parseExecutionDetailsRows } = await import('../routes/liveDetailsExecutionParser.js');
  const timestamp = '2026-12-01T10:00:00Z';
  const empty = '{"content":[]}';
  const base = { event_timestamp: timestamp, is_error: false, tool_name: null, tool_input: null, metadata: null };
  const rows = [
    { ...base, event_type: 'system', content: empty },
    { ...base, event_type: 'assistant', content: JSON.stringify({ content: [{ type: 'text', text: empty }] }) },
    { ...base, event_type: 'user', content: JSON.stringify({ content: [{ type: 'tool_result', tool_use_id: 'tool', content: empty }] }) },
    { ...base, event_type: 'result', content: '{"content":[],"recordCount":0}' },
    { ...base, event_type: 'result', content: '{"content":[{"type":"text","text":"distinct terminal answer"}]}' },
    { ...base, event_type: 'result', content: empty },
    { ...base, event_type: 'result', content: empty, is_error: true },
  ];
  const events = parseExecutionDetailsRows(rows).events;
  assert.deepEqual(events.map(event => [event.type, event.content ?? event.result]), [
    ['thought', empty], ['tool_result', empty], ['thought', rows[3].content],
    ['thought', rows[4].content], ['tool_result', 'Execution error'],
  ]);
  assert.equal(events.at(-1)?.isError, true);
});
