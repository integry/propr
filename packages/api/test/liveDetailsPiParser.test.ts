import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';

after(async () => {
  const { closeConnection } = await import('@propr/core');
  await closeConnection();
});

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../test/fixtures/pi');
const fixture = (name: string) => fs.readFileSync(path.join(fixtures, name), 'utf8');

test('Pi JSON output is detected as its own stored output format', async () => {
  const { detectStoredOutputFormat } = await import('../routes/liveDetailsStoredOutputFormat.js');
  for (const name of ['pi-1.6.1-json-tool-task.jsonl', 'pi-1.6.1-json-codemode-mcp.jsonl', 'pi-1.6.1-json-scout-mcp.jsonl']) {
    assert.equal(detectStoredOutputFormat(fixture(name)), 'pi', name);
  }
  // A live stream that has not reached its session header yet.
  assert.equal(detectStoredOutputFormat('{"type":"turn_start"}\n'), 'pi');
  // A bare "session" record without Pi's header fields is not Pi.
  assert.equal(detectStoredOutputFormat('{"type":"session"}\n'), 'unknown');
});

test('the live view shows a codemode script and the MCP calls it made as readable tool events', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const { parsed, format } = parseStoredOutputContent(fixture('pi-1.6.1-json-codemode-mcp.jsonl'));
  assert.equal(format, 'pi');
  const tools = parsed!.events.filter(event => event.type === 'tool_use').map(event => event.toolName);
  assert.deepEqual(tools, ['codemode', 'propr_repository/read_repository_file']);
  const results = parsed!.events.filter(event => event.type === 'tool_result');
  assert.equal(results.length, 2, 'one result for the nested MCP call and one for the script');
  assert.ok(parsed!.events.some(event => event.type === 'thought' && String(event.content).includes('FINAL ANSWER')));
});

test('the stored view names a directly declared MCP tool <server>/<tool>', async () => {
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const { parsed } = parseStoredOutputContent(fixture('pi-1.6.1-json-scout-mcp.jsonl'));
  const use = parsed!.events.find(event => event.type === 'tool_use');
  assert.equal(use?.toolName, 'propr_repository/read_repository_file');
  assert.deepEqual(use?.input, { path: 'README.md' });
});

/** What a read shows of tool calls and blocks: [kind, call id or text, tool name]. */
function shape(events: Array<Record<string, unknown>>): unknown[][] {
  return events.flatMap(event => {
    // The live view prefixes a call's ID with its stream; the call ID is the rest.
    // That rest is URI-encoded in the live event ID (`call_1/1` reads `call_1%2F1`).
    if (event.type === 'tool_use') return [['tool_use', decodeURIComponent(String(event.id).replace(/^live:.*?:tool_use:external:/, '')), event.toolName]];
    if (event.type === 'tool_result') return [['tool_result', event.toolUseId, event.isError === true]];
    // Both views mark Pi thinking as internal reasoning; parity covers it and the visible text.
    if (event.type === 'thought' || event.type === 'assistant') return [[event.internalReasoning === true ? 'reasoning' : 'text', event.content]];
    return [];
  });
}

async function liveAndStored(output: string) {
  const { LiveOutputProjector } = await import('../services/liveOutputStream.js');
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const live = new LiveOutputProjector({ taskId: 'pi', epoch: '1', offset: 0 }).feed(output, 0) as Array<Record<string, unknown>>;
  const { parsed } = parseStoredOutputContent(output);
  return { live: shape(live), stored: shape(parsed!.events as Array<Record<string, unknown>>) };
}

test('the stored Pi trace pairs every tool result with its call, as the live view does', async () => {
  const { live, stored } = await liveAndStored(fixture('pi-1.6.1-json-tool-task.jsonl'));
  assert.deepEqual(stored, live);
  // The edit call is known only from its tool_execution_end.
  assert.ok(stored.some(([kind, id, name]) => kind === 'tool_use' && id === '6UNoPXH4u' && name === 'edit'));
  stored.forEach(([kind, id], index) => {
    if (kind === 'tool_result') assert.ok(stored.slice(0, index).some(([k, i]) => k === 'tool_use' && i === id), `call for ${String(id)}`);
  });
});

test('a stored Pi trace cut after text_end keeps the completed blocks, as the live view does', async () => {
  const lines = fixture('pi-1.6.1-json-streamed-blocks.jsonl').split('\n');
  const cut = `${lines.slice(0, lines.findIndex(line => line.includes('"text_end"')) + 1).join('\n')}\n`;
  const { live, stored } = await liveAndStored(cut);
  assert.deepEqual(live, [['reasoning', 'Read the file first, then fix.'], ['text', 'Reading math.js before editing.']]);
  assert.deepEqual(stored, live);
});

test('a retained Pi stream starting at turn_end keeps the failed tool result in the stored trace, as the live view does', async () => {
  const output = [
    JSON.stringify({ type: 'turn_end', toolResults: [{
      role: 'toolResult', toolCallId: 'call-failed', toolName: 'bash', timestamp: 1795790302000,
      content: [{ type: 'text', text: 'npm test: 2 failing' }], isError: true,
    }] }),
    JSON.stringify({ type: 'agent_settled', aborted: false }),
  ].join('\n') + '\n';
  const { live, stored } = await liveAndStored(output);
  assert.deepEqual(live, [['tool_use', 'call-failed', 'bash'], ['tool_result', 'call-failed', true]]);
  assert.deepEqual(stored, live);
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const result = parseStoredOutputContent(output).parsed!.events.find(event => event.type === 'tool_result');
  assert.equal(result?.result, 'npm test: 2 failing');
  assert.equal(result?.timestamp, new Date(1795790302000).toISOString(), 'the result keeps its own time');
  const { LiveOutputProjector } = await import('../services/liveOutputStream.js');
  const liveResult = new LiveOutputProjector({ taskId: 'pi', epoch: '1', offset: 0 }).feed(output, 0).find(event => event.type === 'tool_result');
  assert.equal(liveResult?.timestamp, result?.timestamp, 'the live result keeps its own time too');
});

test('a turn_end after the execution and message copies adds no second stored result', async () => {
  const result = { content: [{ type: 'text', text: 'tests pass' }], isError: false };
  const output = [
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'npm test' } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', result, isError: false }),
    JSON.stringify({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', timestamp: 1795790302000, ...result } }),
    JSON.stringify({ type: 'turn_end', toolResults: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', ...result }] }),
  ].join('\n') + '\n';
  const { live, stored } = await liveAndStored(output);
  assert.deepEqual(stored, [['tool_use', 'call-1', 'bash'], ['tool_result', 'call-1', false]]);
  assert.deepEqual(stored, live);
});

test('the stored Pi trace keeps every completed thinking block as internal reasoning, as the live view does', async () => {
  const { live, stored } = await liveAndStored(fixture('pi-1.6.1-json-streamed-blocks.jsonl'));
  // The live view also announces the final provider error as text; that notice is not a block.
  assert.deepEqual(stored, live.filter(([kind, text]) => !(kind === 'text' && String(text).startsWith('Pi stopped ('))));
  assert.deepEqual(stored.filter(([kind]) => kind === 'reasoning'), [
    ['reasoning', 'Read the file first, then fix.'],
    ['reasoning', 'subtract adds instead of subtracting.'],
  ]);
});

test('a retained Pi stream starting at the final turn_end or agent_end shows the final answer and its usage, live and stored', async () => {
  const { LiveOutputProjector } = await import('../services/liveOutputStream.js');
  const { parseStoredOutputContent } = await import('../routes/liveDetailsRoutes.js');
  const lines = fixture('pi-1.6.1-json-scout-mcp.jsonl').split('\n').filter(Boolean);
  const types = lines.map(line => JSON.parse(line).type as string);
  const usageOf = (usage: Record<string, unknown> | undefined) => [usage?.input_tokens, usage?.output_tokens];
  const read = (start: number) => {
    const output = `${lines.slice(start).join('\n')}\n`;
    const projector = new LiveOutputProjector({ taskId: 'pi', epoch: '1', offset: 0 });
    const live = projector.feed(output, 0) as Array<Record<string, unknown>>;
    const { parsed } = parseStoredOutputContent(output);
    return {
      live: shape(live), stored: shape(parsed!.events as Array<Record<string, unknown>>),
      liveUsage: usageOf(projector.snapshot().tokenUsage as Record<string, unknown> | undefined),
      storedUsage: usageOf(parsed!.tokenUsage as Record<string, unknown> | undefined),
    };
  };
  for (const start of [types.lastIndexOf('turn_end'), types.indexOf('agent_end')]) {
    const { live, stored, liveUsage, storedUsage } = read(start);
    assert.deepEqual(live, [['text', 'FINAL ANSWER']], types[start]);
    assert.deepEqual(stored, live, types[start]);
    assert.deepEqual(liveUsage, [10, 5], types[start]);
    assert.deepEqual(storedUsage, liveUsage, types[start]);
  }
  // A full read counts each assistant message once, whichever copies of it it sees.
  const full = read(0);
  assert.equal(full.live.filter(([, text]) => text === 'FINAL ANSWER').length, 1);
  assert.deepEqual(full.liveUsage, [20, 10]);
  assert.deepEqual(full.storedUsage, [20, 10]);
});

for (const [name, tools] of [
  ['pi-1.6.1-json-scout-mcp.jsonl', ['propr_repository/read_repository_file']],
  ['pi-1.6.1-json-codemode-mcp.jsonl', ['codemode', 'propr_repository/read_repository_file']],
] as const) {
  test(`the live view names the MCP tools of ${name} as the stored view does`, async () => {
    const { live, stored } = await liveAndStored(fixture(name));
    assert.deepEqual(live, stored);
    assert.deepEqual(live.filter(([kind]) => kind === 'tool_use').map(([, , toolName]) => toolName), tools);
  });
}
