// AGY_BINARY=/absolute/path/to/agy node --test test/antigravityCliBinary.test.mjs
// Run against the verified Linux binary without using a real account or model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const binary = process.env.AGY_BINARY;
const options = { skip: !binary && 'Set AGY_BINARY to the verified agy executable' };

async function run(t, args, respond, previous) {
  const home = previous?.home ?? mkdtempSync(join(tmpdir(), 'propr-agy-'));
  const real = join(home, 'repo');
  const cwd = join(home, 'workspace');
  if (!previous) {
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(real);
    symlinkSync(real, cwd);
  }
  const env = { HOME: home, PWD: cwd, PATH: process.env.PATH, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  const version = execFileSync(binary, ['--version'], { cwd, env, encoding: 'utf8' }).trim();
  assert.equal(version, JSON.parse(readFileSync(new URL('./fixtures/antigravity-verifier-canonical.json', import.meta.url))).cliVersion);
  let requests = 0;
  if (respond) {
    const server = createServer((req, res) => {
      req.resume();
      respond(res, ++requests, real);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
    env.GEMINI_API_KEY = 'test-only';
    args = ['--settings', '{"modelProvider":"gemini"}', ...args];
  }
  const child = spawn(binary, ['--no-server', ...args], { cwd, env, timeout: 30000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end();
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null, stderr);
  return { code, stdout, stderr, requests, real, cwd, home };
}

const stream = ['--output-format', 'stream-json'];
const events = stdout => stdout.trim().split('\n').map(line => JSON.parse(line));

for (const mode of ['print', 'stream-json']) {
  test(`agy rejects missing credentials in ${mode} mode without prompting`, options, async t => {
    const args = mode === 'print' ? ['-p', 'hello'] : ['--input-format', 'stream-json', ...stream];
    const { code, stderr, stdout } = await run(t, args);
    assert.equal(code, 1);
    assert.match(stderr, /authentication required.*'agy login' or 'agy'/);
    if (mode === 'stream-json') {
      const { result } = events(stdout).at(-1);
      assert.equal(result.status, 'ERROR');
      assert.equal(result.num_turns, 0);
    }
  });
}

const chunk = part => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] } }] })}\n\n`;

for (const streaming of [false, true]) {
  test(`agy stops on unsupported location ${streaming ? 'mid-stream' : 'before generation'}`, options, async t => {
    const error = JSON.stringify({ error: {
      code: 400, status: 'FAILED_PRECONDITION', message: 'This feature is not available in your location.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UNSUPPORTED_LOCATION' }],
    } });
    const result = await run(t, ['-p', 'hello', ...(streaming ? stream : [])], res => {
      if (streaming) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(chunk({ text: 'Partial answer' }) + `data: ${error}\n\n`);
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(error);
      }
    });
    assert.equal(result.requests, 1);
    assert.notEqual(result.code, 0);
    const diagnostic = JSON.parse(result.stderr.match(/^AGY_ERROR: (.+)$/m)[1]);
    assert.equal(diagnostic.retryable, false);
    assert.match(diagnostic.short_error, /not available in your location/);
    if (streaming) {
      const output = events(result.stdout);
      // agy may coalesce text deltas, but only a started response has this step.
      assert.ok(output.some(({ step_update: step }) => step?.step_type === 'agent_response' && step.state === 'ERROR'));
      assert.equal(output.at(-1).result.status, 'ERROR');
    }
  });
}

test('accept-edits permits a real-path write inside a symlinked workspace', options, async t => {
  const result = await run(t, ['--mode', 'accept-edits', ...stream, '-p', 'write sample.txt'], (res, n, real) => {
    const part = n === 1 ? { functionCall: {
      name: 'write_file', args: { Path: join(real, 'sample.txt'), Content: 'ok', Overwrite: false },
    } } : { text: 'done' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(chunk(part));
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(events(result.stdout)[0].init.cwd, result.cwd);
  assert.equal(readFileSync(join(result.real, 'sample.txt'), 'utf8'), 'ok');
});

test('headless agy resumes the saved conversation through a symlinked workspace', options, async t => {
  const respond = res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(chunk({ text: 'done' }));
  };
  const args = ['--dangerously-skip-permissions', ...stream, '-p', 'hello'];
  const first = await run(t, args, respond);
  assert.equal(first.code, 0, first.stderr);
  const id = events(first.stdout)[0].conversation_id;
  assert.ok(id);
  const resumed = await run(t, ['--conversation', id, ...args], respond, first);
  assert.equal(resumed.code, 0, resumed.stderr);
  const output = events(resumed.stdout);
  assert.equal(output[0].conversation_id, id);
  assert.equal(output.at(-1).result.status, 'SUCCESS');
});
