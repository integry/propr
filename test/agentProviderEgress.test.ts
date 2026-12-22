import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { wrapDockerRunArgsWithRepoSetup } from '../packages/core/src/claude/docker/repoSetupWrapper.js';
import { executeDockerCommand } from '../packages/core/src/claude/docker/dockerExecutor.js';
import { buildCodexStreamConfigArgs, resolveCodexStreamConfig } from '../packages/core/src/agents/impl/utils/codexDockerArgsBuilder.js';
import { AGENT_EGRESS_PROXY_SUPPORT } from '../packages/core/src/network/egressAllowlist.js';
import { executeWithNetworkPolicy } from '../packages/core/src/network/egressExecution.js';
import { closeConnection } from '../packages/core/src/db/connection.js';
import type { AgentType } from '../packages/core/src/agents/types.js';

// Runs each agent CLI marked supported in AGENT_EGRESS_PROXY_SUPPORT inside a
// restricted container, with only its built-in allowlist and a deliberately
// invalid credential. The provider's authentication error proves its real
// transport (HTTPS, and Codex's WebSocket stream) went through the proxy: the
// container has no DNS and no route, so a client that ignored the proxy
// variables would fail to resolve the host instead. It needs Docker, the
// internet and PROPR_TEST_AGENT_IMAGE (the unified agent image); with
// PROPR_TEST_REQUIRE_DOCKER=1 a missing prerequisite fails instead of skipping.
const image = process.env.PROPR_TEST_AGENT_IMAGE;
const missing = !image ? 'set PROPR_TEST_AGENT_IMAGE to the unified agent image'
    : spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0 ? 'docker is needed for the provider egress test' : undefined;
const skip = missing && process.env.PROPR_TEST_REQUIRE_DOCKER !== '1' ? missing : false;

after(closeConnection);

const PROMPT = 'Reply with the single word OK.';
const codexTransport = (transport: 'websocket' | 'sse') => buildCodexStreamConfigArgs({ ...resolveCodexStreamConfig({}), transport, maxRetries: 0 })
    .map(arg => `'${arg.replaceAll("'", `'\\''`)}'`).join(' ');

/** One invocation per supported transport, each with a credential the provider rejects. */
const CASES: Array<{ name: string; agent: AgentType; env: string[]; setup?: string; command: string }> = [
    {
        // stream-json carries the provider's error (text mode only prints "Execution error"); the
        // non-essential traffic (telemetry, error reporting, auto-update) is denied by the proxy anyway.
        // Claude Code retries the 401 ten times with backoff (~3 minutes), outlasting the timeout, so
        // retries are off: the first rejection already proves the request went through the proxy.
        name: 'Claude Code', agent: 'claude',
        env: ['ANTHROPIC_API_KEY=sk-ant-propr-egress-invalid', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', 'CLAUDE_CODE_MAX_RETRIES=0'],
        command: `claude -p '${PROMPT}' --max-turns 1 --output-format stream-json --verbose`,
    },
    {
        name: 'Codex (WebSocket stream)', agent: 'codex', env: ['OPENAI_API_KEY=sk-propr-egress-invalid', 'CODEX_API_KEY=sk-propr-egress-invalid'],
        command: `codex exec --ephemeral --skip-git-repo-check ${codexTransport('websocket')} '${PROMPT}'`,
    },
    {
        name: 'Codex (SSE stream)', agent: 'codex', env: ['OPENAI_API_KEY=sk-propr-egress-invalid', 'CODEX_API_KEY=sk-propr-egress-invalid'],
        command: `codex exec --ephemeral --skip-git-repo-check ${codexTransport('sse')} '${PROMPT}'`,
    },
    {
        name: 'Grok Build', agent: 'grok', env: ['XAI_API_KEY=xai-propr-egress-invalid'],
        command: `grok -p '${PROMPT}' --output-format streaming-json -m grok-4.7`,
    },
    // Use a model in the pinned CLI's bundled Anthropic catalog. Sonnet 4.5 is
    // absent in 2.5.1, so a fresh container failed before contacting Anthropic.
    { name: 'OpenCode', agent: 'opencode', env: ['ANTHROPIC_API_KEY=sk-ant-propr-egress-invalid'], command: `opencode run --model anthropic/claude-sonnet-4-6 '${PROMPT}'` },
    {
        // The container command here is bash, so mirror vibe-entrypoint.sh's
        // prompt-file selection: native in Vibe 3, Python adapter on older images.
        name: 'Vibe', agent: 'vibe', env: ['MISTRAL_API_KEY=propr-egress-invalid'],
        setup: `printf '%s' '${PROMPT}' > /tmp/propr-egress-prompt.txt && export PROPR_VIBE_PROMPT_FILE=/tmp/propr-egress-prompt.txt`,
        command: `/bin/bash -c '
            if vibe --help 2>/dev/null | grep -q -- "--prompt-file"; then
                exec vibe --prompt-file "$PROPR_VIBE_PROMPT_FILE" --output json
            fi
            exec propr-vibe-prompt-file --output json
        '`,
    },
    {
        // JSON mode reports the provider's 401 in the assistant message's errorMessage.
        name: 'Pi', agent: 'pi', env: ['ANTHROPIC_API_KEY=sk-ant-propr-egress-invalid'],
        command: `pi -p --mode json --no-session --model anthropic/claude-sonnet-4-5 '${PROMPT}' </dev/null`,
    },
];

/** What a client that bypassed the proxy reports inside a container without DNS or a route. */
const BYPASSED_PROXY = /ENOTFOUND|EAI_AGAIN|getaddrinfo|Could not resolve host|Name or service not known|Temporary failure in name resolution|failed to lookup address|dns error|Network is unreachable|ENETUNREACH/i;
/** The provider's answer to the invalid credential. */
const PROVIDER_REJECTED = /\b401\b|\b403\b|unauthori[sz]ed|invalid[ _-]?(?:x-)?api[ _-]?key|incorrect api key|authentication|invalid bearer|not authenticated|api key (?:is )?invalid/i;

test('every agent CLI marked supported is covered by a provider transport case', () => {
    const supported = Object.entries(AGENT_EGRESS_PROXY_SUPPORT).filter(([, entry]) => entry.supported).map(([agent]) => agent).sort();
    assert.deepEqual([...new Set(CASES.map(entry => entry.agent))].sort(), supported);
});

// Grok 2.0.21 and 2.0.25 map a rejected GET /v1/api-key to the same local error as a
// missing key or TLS failure. Never treat "Not signed in" alone as evidence.
// Keep the synthetic key on the CLI. After verifying its own proxy record,
// independently check the same endpoint's challenge in a fresh restricted
// container. xAI documents 401 for a missing Authorization header; an incorrect
// key can return 400, indistinguishable from a bad request by status alone.
// https://docs.grok.com/developers/debugging (all endpoints, including GET /v1/api-key)
const GROK_STATUS = `curl -q -sS --max-time 30 --output /dev/null --write-out 'grok-status=%{http_code}\\n' https://api.x.ai/v1/api-key`;

function assertGrokTransport(output: string, allowed: number, denied: number, targets: string[]) {
    assert.match(output, /^\{"type":"error","message":"Not signed in\. To authenticate without a browser,.*XAI_API_KEY.*\}$/m);
    assert.match(output, /^propr-exit=1$/m);
    assert.equal(allowed, 1, 'expected a single Grok key check, not retries or model discovery');
    assert.equal(denied, 0, 'the Grok API lookup must not have been denied after DNS resolution');
    assert.deepEqual(targets, ['api.x.ai'], 'expected only the Grok API lookup');
}

function assertGrokStatus(output: string) {
    assert.deepEqual(output.match(/^grok-status=.*$/gm), ['grok-status=401'], 'expected one unauthenticated Grok API challenge');
    assert.match(output, /^propr-exit=0$/m);
}

test('Grok login hints require a provider connection and an independent authentication challenge', () => {
    const hint = '{"type":"error","message":"Not signed in. To authenticate without a browser, set XAI_API_KEY"}\npropr-exit=1';
    assertGrokTransport(hint, 1, 0, ['api.x.ai']);
    assert.throws(() => assertGrokTransport(hint, 0, 0, []));
    assert.throws(() => assertGrokTransport(hint, 1, 0, ['github.com']));
    assert.throws(() => assertGrokTransport(hint, 1, 0, ['github.com', 'api.x.ai']));
    assert.throws(() => assertGrokTransport(hint, 1, 1, ['api.x.ai']));
    assert.throws(() => assertGrokTransport(hint, 3, 0, ['api.x.ai', 'api.x.ai', 'api.x.ai']));
    assert.throws(() => assertGrokTransport('Not signed in', 1, 0, ['api.x.ai']));
    assert.match(GROK_STATUS, /^curl -q .* https:\/\/api\.x\.ai\/v1\/api-key$/);
    assert.doesNotMatch(GROK_STATUS, /Authorization|XAI_API_KEY|--user\b|--oauth2-bearer/i);
    assertGrokStatus('grok-status=401\npropr-exit=0');
    assert.throws(() => assertGrokStatus('grok-status=400\ngrok-status=401\npropr-exit=0'));
    for (const code of ['000', '200', '400', '403', '429', '500']) assert.throws(() => assertGrokStatus(`grok-status=${code}\npropr-exit=0`));
    assert.throws(() => assertGrokStatus('grok-status=401\npropr-exit=1'));
});

for (const entry of CASES) {
    test(`${entry.name} reaches its provider only through the restricted proxy`, { skip, timeout: 300_000 }, async t => {
        assert.ok(!missing, missing);
        const socketRoot = await mkdtemp(path.join(tmpdir(), 'propr-provider-egress-'));
        const previous = process.env.PROPR_EGRESS_SOCKET_DIR;
        process.env.PROPR_EGRESS_SOCKET_DIR = socketRoot;
        try {
            const args = wrapDockerRunArgsWithRepoSetup([
                'run', '--rm', '--network', 'bridge', '--user', '0:0', ...entry.env.flatMap(value => ['-e', value]), image!,
            ], image!, entry.agent);
            const lookup = entry.agent === 'grok' ? t.mock.method(dns, 'lookup') : undefined;
            const runRestricted = (command: string) => executeWithNetworkPolicy(
                { mode: 'restricted', source: 'workflow', allow: [] },
                () => executeDockerCommand('docker', [...args, '/bin/bash', '-c', `${entry.setup ? `${entry.setup} && ` : ''}timeout 150 ${command} 2>&1; echo "propr-exit=$?"`], { timeout: 240_000 }),
            );
            const { result, report } = await runRestricted(entry.command);
            const output = `${result.stdout}\n${result.stderr}`;
            const details = `${output.slice(-4000)}\nproxy report: ${JSON.stringify(report)}`;
            assert.equal(report.restrictedContainers, 1);
            assert.doesNotMatch(output, /propr-exit=124\b/, `${entry.name} hung instead of finishing:\n${details}`);
            assert.doesNotMatch(output, BYPASSED_PROXY, `${entry.name} tried to reach the network without the proxy:\n${details}`);
            assert.ok(report.allowedConnections >= 1, `${entry.name} opened no connection through the proxy:\n${details}`);
            assert.equal(report.failedConnections, 0, `allowed provider hosts must be reachable:\n${details}`);
            if (lookup && !PROVIDER_REJECTED.test(output)) {
                assertGrokTransport(output, report.allowedConnections, report.deniedConnections, lookup.mock.calls.map(call => call.arguments[0]));
                const check = await runRestricted(GROK_STATUS);
                assert.equal(check.report.restrictedContainers, 1);
                assert.equal(check.report.allowedConnections, 1);
                assert.equal(check.report.deniedConnections, 0);
                assert.equal(check.report.failedConnections, 0);
                assertGrokStatus(check.result.stdout);
                return;
            }
            assert.match(output, PROVIDER_REJECTED, `${entry.name} got no answer from its provider:\n${details}`);
        } finally {
            if (previous === undefined) delete process.env.PROPR_EGRESS_SOCKET_DIR; else process.env.PROPR_EGRESS_SOCKET_DIR = previous;
            await rm(socketRoot, { recursive: true, force: true });
        }
    });
}
