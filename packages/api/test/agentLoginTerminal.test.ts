import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { AGENT_LOGIN_DESCRIPTORS } from '@propr/shared';
import { AgentLoginTerminal, sanitizeTerminalChunk, type TerminalSanitizerState } from '../services/agentLoginTerminal.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'agentLoginTranscripts');

/**
 * Transcripts recorded from the real CLIs in a 120x40 PTY with
 * TERM=xterm-256color, the environment the remote logins use (Claude Code
 * 2.1.330, Codex 0.171.0). The OAuth state and PKCE values are from
 * abandoned logins.
 */
const transcript = (name: string) => fs.readFileSync(path.join(fixtures, name), 'utf8');

/** Feeds a transcript in fixed-size chunks so escape sequences straddle chunk boundaries. */
function sanitize(text: string, chunkSize = 7): string {
  const state: TerminalSanitizerState = { escapeState: 'text' };
  let output = '';
  const characters = Array.from(text);
  for (let index = 0; index < characters.length; index += chunkSize) {
    output += sanitizeTerminalChunk(state, characters.slice(index, index + chunkSize).join(''));
  }
  return output;
}

describe('OpenCode login terminal', () => {
  test('renders split SGR and character-sized chunks like the whole menu', () => {
    const chunks = ['\u001b', '[90m┌\u001b[39m  Connect an integration\r\n',
      '\u001b[?25l◆  Select integration\r\n│  ● OpenCode\r\n│  ○ OpenAI\r\n└'];
    const text = chunks.join('');
    const render = (frames: string[]) => {
      const terminal = new AgentLoginTerminal(1024);
      for (const frame of frames) terminal.append(frame);
      return terminal.snapshot();
    };
    const expected = '┌  Connect an integration\n◆  Select integration\n│  ● OpenCode\n│  ○ OpenAI\n└';
    assert.equal(render([text]), expected);
    assert.equal(render(chunks), expected);
    assert.equal(render(Array.from(text)), expected);
  });

  test('overwrites CR-redrawn rows and applies OpenCode cursor-up/erase redraws', () => {
    const terminal = new AgentLoginTerminal(1024);
    const text = 'Loading providers…\r\u001b[2KConnect an integration\r\n'
      + '│  ● OpenCode\r\n│  ○ OpenAI\r\n└'
      + '\u001b[999D\u001b[2A\u001b[J│  ○ OpenCode\r\n│  ● OpenAI\r\n└';
    for (const character of text) terminal.append(character);
    assert.equal(terminal.snapshot(), 'Connect an integration\n│  ○ OpenCode\n│  ● OpenAI\n└');
  });
});

const AUTHORIZE_URL = /https:\/\/claude\.com\/cai\/oauth\/authorize\?\S+/gu;

function assertFullClaudeAuthorizeUrl(url: string) {
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('client_id'), '9d1c250a-e61b-44d9-88ed-5944d1962f5e');
  assert.equal(parsed.searchParams.get('redirect_uri'), 'https://platform.claude.com/oauth/code/callback');
  assert.match(parsed.searchParams.get('code_challenge') ?? '', /^[\w-]{43}$/u);
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.match(parsed.searchParams.get('state') ?? '', /^[\w-]{43}$/u);
}

/**
 * The recorded hyperlink re-laid out the way a full-screen renderer redraws
 * it at 120 columns: the label is wrapped across rows, the rows are cleared
 * and rewritten with cursor movement, and part of the label is overwritten.
 * Only the OSC 8 target still holds the whole URL.
 */
function redrawnAt120Columns(recorded: string): string {
  const opener = '\u001b]8;;';
  const start = recorded.indexOf(opener);
  const end = recorded.indexOf('\u0007', start);
  assert.ok(start >= 0 && end > start);
  const url = recorded.slice(start + opener.length, end);
  const rows = url.match(/.{1,120}/gu) ?? [];
  const label = rows.map((row, index) => `\u001b[${index + 3};1H\u001b[2K${row}`).join('');
  const overwrite = `\u001b[3;30H\u001b[0K…\r`;
  return recorded.slice(0, start)
    + `\u001b[?25l\u001b]8;;${url}\u001b\\\u001b[94m${label}\u001b[39m${overwrite}\u001b]8;;\u001b\\\u001b[?25h\r\n`
    + 'Paste code here if prompted > ';
}

describe('agent login terminal sanitizer', () => {
  test('keeps the full Claude authorize URL from a recorded 120-column login with an OSC 8 hyperlink', () => {
    const output = sanitize(transcript('claude-auth-login-120x40.transcript'));
    assert.match(output, /^Opening browser to sign in…\nIf the browser didn't open, visit:\n/u);
    assert.match(output, /Paste code here if prompted > $/u);
    const urls = output.match(AUTHORIZE_URL) ?? [];
    assert.equal(urls.length, 1, 'the label already shows the target, so it is not repeated');
    assertFullClaudeAuthorizeUrl(urls[0]);
    const controls = Array.from(output).filter(value => value !== '\n' && (value < ' ' || (value >= '\u007f' && value <= '\u009f')));
    assert.deepEqual(controls, []);
  });

  test('a redrawn or overwritten hyperlink label still yields the full URL from its OSC 8 target', () => {
    for (const chunkSize of [1, 7, 4096]) {
      const output = sanitize(redrawnAt120Columns(transcript('claude-auth-login-120x40.transcript')), chunkSize);
      const urls = output.match(AUTHORIZE_URL) ?? [];
      assert.ok(urls.length >= 1, output);
      assertFullClaudeAuthorizeUrl(urls.at(-1)!);
      assert.equal(output.includes('[2K'), false);
    }
  });

  test('a label wrapped across rows but otherwise identical to its target still yields the full URL contiguously', () => {
    const recorded = transcript('claude-auth-login-120x40.transcript');
    const opener = '\u001b]8;;';
    const start = recorded.indexOf(opener);
    const end = recorded.indexOf('\u0007', start);
    const url = recorded.slice(start + opener.length, end);
    assert.ok(url.length > 120);
    const wrapped = (url.match(/.{1,120}/gu) ?? []).join('\r\n');
    const text = `visit:\r\n\u001b]8;;${url}\u001b\\${wrapped}\u001b]8;;\u001b\\\r\nPaste code here if prompted > `;
    for (const chunkSize of [1, 2, 7, 119, 120, 121, 4096]) {
      const output = sanitize(text, chunkSize);
      assert.ok(output.startsWith(`visit:\n${wrapped.replace(/\r\n/gu, '\n')}`), `chunk ${chunkSize}: the wrapped label is shown`);
      const urls = output.match(AUTHORIZE_URL) ?? [];
      assert.ok(urls.includes(url), `chunk ${chunkSize}: ${output}`);
      assertFullClaudeAuthorizeUrl(urls.at(-1)!);
    }
  });

  test('a label holding its target followed by more text on the same word still writes the target out', () => {
    const state: TerminalSanitizerState = { escapeState: 'text' };
    const output = sanitizeTerminalChunk(state, '\u001b]8;;https://example.test/a\u0007https://example.test/a.\u001b]8;;\u0007\n')
      + sanitizeTerminalChunk(state, '\u001b]8;;https://example.test/b\u0007go https://example.test/b now\u001b]8;;\u0007\n');
    assert.equal(output, 'https://example.test/a. https://example.test/a\ngo https://example.test/b now\n');
  });

  test('a hyperlink whose label is not its target is written out as plain text', () => {
    const state: TerminalSanitizerState = { escapeState: 'text' };
    const output = sanitizeTerminalChunk(state, '\u001b]8;id=1;https://example.test/a?b=c\u0007Sign in\u001b]8;;\u0007\r\n')
      + sanitizeTerminalChunk(state, '\u009d8;;https://example.test/next\u009cnext\u009d8;;\u009c\n');
    assert.equal(output, 'Sign in https://example.test/a?b=c\nnext https://example.test/next\n');
  });

  test('non-link OSC bodies, unsafe targets and oversized strings stay hidden', () => {
    const state: TerminalSanitizerState = { escapeState: 'text' };
    const output = sanitizeTerminalChunk(state, '\u001b]0;private title\u0007a')
      + sanitizeTerminalChunk(state, '\u001b]8;;not a uri\u0007b\u001b]8;;\u0007')
      + sanitizeTerminalChunk(state, `\u001b]8;;https://x.test/${'y'.repeat(20_000)}\u0007c\u001b]8;;\u0007`)
      + sanitizeTerminalChunk(state, '\u001bPq#0;payload\u001b\\d');
    assert.equal(output, 'abcd');
    assert.equal(state.controlString, undefined);
    assert.equal(state.hyperlink, undefined);
  });

  test('the codex device login keeps the verification URL and the one-time code', () => {
    const output = sanitize(transcript('codex-login-device-auth-120x40.transcript'));
    assert.match(output, /^ {3}https:\/\/auth\.openai\.com\/codex\/device$/mu);
    assert.match(output, /^ {3}9U82-RLAS3$/mu);
    assert.equal(output.includes('\u001b'), false);
  });

  test('the Claude login asks the CLI for the full sign-in link instead of the compacted one', () => {
    // Without CLAUDE_CODE_FULL_SIGN_IN_LINK the CLI itself prints only
    // `oauth/authorize?<scope bits><code_challenge>`; nothing is lost in the sanitizer.
    const compact = sanitize(transcript('claude-auth-login-compact-link-120x40.transcript'));
    assert.match(compact, /^https:\/\/claude\.ai\/oauth\/authorize\?z-[\w-]{43}$/mu);
    assert.equal(compact.includes('client_id'), false);
    assert.deepEqual(AGENT_LOGIN_DESCRIPTORS.claude.environment, { CLAUDE_CODE_FULL_SIGN_IN_LINK: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  });
});
