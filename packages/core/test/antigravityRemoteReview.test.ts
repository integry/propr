import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import type { AgentRunSpec } from '../src/agents/runtime/types.js';
import { db } from '../src/db/connection.js';

// Native-host fixtures: provider `~/...` defaults expand against HOME.
const previousContainerized = process.env.PROPR_CONTAINERIZED;
process.env.PROPR_CONTAINERIZED = '0';
after(() => {
    if (previousContainerized === undefined) delete process.env.PROPR_CONTAINERIZED;
    else process.env.PROPR_CONTAINERIZED = previousContainerized;
});

const registry = await import('../src/agents/runtime/registry.js');
type RunResult = { stdout: string; stderr: string; exitCode: number | null };
let nextResult: RunResult = { stdout: '', stderr: '', exitCode: 0 };
let launched: { spec: AgentRunSpec; stdinData?: string } | undefined;
await mock.module('../src/agents/runtime/registry.js', { namedExports: {
    ...registry,
    runAgent: async (_config: unknown, spec: AgentRunSpec, options: { stdinData?: string }) => {
        launched = { spec, stdinData: options.stdinData };
        return nextResult;
    },
} });
const { AntigravityAgent } = await import('../src/agents/impl/AntigravityAgent.js');
const { ANTIGRAVITY_AGENT_START_MARKER, extractAntigravityFailureDetail } = await import('../src/agents/impl/utils/antigravityFailureDetail.js');
after(async () => { mock.restoreAll(); await db.destroy(); });

const model = 'antigravity-gemini-3.8-flash';
const RUNTIMES = ['fly-machines', 'sprites'] as const;
const reviewOptions = { model, repository: 'integry/propr-fly-fixture', prNumber: 164, executionType: 'pr-review', responseFormat: 'text' as const, suppressLlmLog: true };

function remoteAgent(runtime: string) {
    return new AntigravityAgent({ id: 'antigravity-flash38', alias: 'antigravity-flash38', type: 'antigravity', enabled: true, runtime,
        configPath: '~/.gemini', dockerImage: 'propr/agent:latest', supportedModels: [model] });
}

/** stderr as the entrypoint writes it for a review run before agy starts. */
const ENTRYPOINT_PREAMBLE = [
    'Warning: GH_TOKEN environment variable not set',
    'GitHub operations may fail',
    'Using disposable Antigravity runtime state',
    'Antigravity config directory mounted at /tmp/propr-antigravity-home/.gemini',
    'Contents of /tmp/propr-antigravity-home/.gemini/:',
    'total 12',
    'drwxr-xr-x 3 node node 4096 Dec  8 07:00 .',
    'Antigravity authentication-related configuration found',
    'Setting up GitHub CLI wrapper to filter operational comments',
    'Executing command: /bin/bash -lc set -e',
    'exec agy --dangerously-skip-permissions "$@" propr-antigravity --print-timeout 3600s --model gemini-3.8-flash-medium',
];

test('remote Antigravity reviews mark the run as having no GitHub token instead of warning about it', async () => {
    for (const runtime of RUNTIMES) {
        launched = undefined;
        nextResult = { stdout: '## Summary\nLooks good.', stderr: ENTRYPOINT_PREAMBLE.join('\n'), exitCode: 0 };
        const result = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(result.success, true, runtime);
        assert.equal(result.response, '## Summary\nLooks good.');
        const env = new Map(launched!.spec.env.map(entry => [entry.name, entry.value]));
        // Remote runtimes have no worker checkout to share, so the review gets no token on purpose.
        assert.equal(env.get('GH_TOKEN'), '', runtime);
        assert.equal(env.get('PROPR_GITHUB_ACCESS'), 'none', runtime);
    }
});

test('a failed remote Antigravity review reports the provider error, not the GH_TOKEN warning', async () => {
    for (const runtime of RUNTIMES) {
        nextResult = {
            stdout: '',
            stderr: [...ENTRYPOINT_PREAMBLE, ANTIGRAVITY_AGENT_START_MARKER, 'Error: model gemini-3.8-flash-medium is unavailable in this region', 'Warning: no Antigravity transcript found to export'].join('\n'),
            exitCode: 1,
        };
        const result = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(result.success, false, runtime);
        assert.doesNotMatch(result.error!, /GH_TOKEN/);
        // Review comments show the first line of the error.
        assert.equal(result.error!.split('\n')[0], 'Analysis failed: Error: model gemini-3.8-flash-medium is unavailable in this region');
    }
});

test('a failed review with only entrypoint output names the exit code', async () => {
    for (const runtime of RUNTIMES) {
        // An older image without the start marker: known entrypoint lines are still dropped.
        nextResult = { stdout: '', stderr: ENTRYPOINT_PREAMBLE.join('\n'), exitCode: 2 };
        const result = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(result.success, false, runtime);
        assert.equal(result.error, 'Analysis failed: Antigravity CLI exited with code 2 without an error message');
    }
});

test('entrypoint lines merged into stdout neither replace the review nor make a failed run succeed', async () => {
    for (const runtime of RUNTIMES) {
        nextResult = { stdout: 'Warning: GH_TOKEN environment variable not set\nGitHub operations may fail\n## Summary\nLooks good.', stderr: '', exitCode: 0 };
        const ok = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(ok.success, true, runtime);
        assert.equal(ok.response, '## Summary\nLooks good.');

        // Merged output from an image with the launch marker, then from one without it.
        for (const stdout of [`Warning: GH_TOKEN environment variable not set\n${ANTIGRAVITY_AGENT_START_MARKER}\n`, 'Warning: GH_TOKEN environment variable not set\n']) {
            nextResult = { stdout, stderr: 'fatal: agy crashed', exitCode: 1 };
            const failed = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
            assert.equal(failed.success, false, runtime);
            assert.equal(failed.error, 'Analysis failed: fatal: agy crashed');
        }
    }
});

test('failure detail keeps provider lines without a marker and drops write-back noise', () => {
    assert.equal(extractAntigravityFailureDetail('Warning: GH_TOKEN environment variable not set\nRequest failed: 429 quota exhausted'), 'Request failed: 429 quota exhausted');
    assert.equal(extractAntigravityFailureDetail(`setup noise\n${ANTIGRAVITY_AGENT_START_MARKER}\n`), undefined);
    assert.equal(extractAntigravityFailureDetail(''), undefined);
});

const MODEL_WARNING_ANSWER = 'Warning: GH_TOKEN environment variable not set\n\nThe entrypoint prints this when the review run has no token.';

test('a plain-text review that quotes an entrypoint diagnostic keeps it when the marker went to stderr', async () => {
    for (const runtime of RUNTIMES) {
        nextResult = { stdout: MODEL_WARNING_ANSWER, stderr: [...ENTRYPOINT_PREAMBLE, ANTIGRAVITY_AGENT_START_MARKER].join('\n'), exitCode: 0 };
        const result = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(result.success, true, runtime);
        assert.equal(result.response, MODEL_WARNING_ANSWER.trim());

        // The whole answer is the diagnostic line: it is still the model's answer.
        nextResult = { stdout: 'Warning: GH_TOKEN environment variable not set', stderr: ANTIGRAVITY_AGENT_START_MARKER, exitCode: 0 };
        const whole = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(whole.success, true, runtime);
        assert.equal(whole.response, 'Warning: GH_TOKEN environment variable not set');
    }
});

test('a plain-text review quoting the launch marker stays whole when the real marker went to stderr', async () => {
    const answer = ['## Summary', 'The entrypoint now prints a launch marker.', '', '```', ANTIGRAVITY_AGENT_START_MARKER, '```', '', '## Findings', 'None.'].join('\n');
    for (const runtime of RUNTIMES) {
        nextResult = { stdout: answer, stderr: [...ENTRYPOINT_PREAMBLE, ANTIGRAVITY_AGENT_START_MARKER].join('\n'), exitCode: 0 };
        const result = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(result.success, true, runtime);
        assert.equal(result.response, answer);
    }
});

test('a plain-text review quoting the launch marker stays whole on an image older than the marker', async () => {
    const answer = ['## Summary', 'The entrypoint now prints a launch marker.', '', '```', ANTIGRAVITY_AGENT_START_MARKER, '```', '', '## Findings', 'None.'].join('\n');
    for (const runtime of RUNTIMES) {
        // Separate streams: the older entrypoint's diagnostics in stderr, with no marker.
        nextResult = { stdout: answer, stderr: ENTRYPOINT_PREAMBLE.join('\n'), exitCode: 0 };
        const separate = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(separate.success, true, runtime);
        assert.equal(separate.response, answer);

        // Merged streams: the older entrypoint's diagnostics lead stdout and are still dropped.
        nextResult = { stdout: [...ENTRYPOINT_PREAMBLE, answer].join('\n'), stderr: '', exitCode: 0 };
        const merged = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(merged.success, true, runtime);
        assert.equal(merged.response, answer);
    }
});

test('merged stdout is cut at the launch marker, not filtered into the answer', async () => {
    for (const runtime of RUNTIMES) {
        nextResult = { stdout: [...ENTRYPOINT_PREAMBLE, ANTIGRAVITY_AGENT_START_MARKER, MODEL_WARNING_ANSWER].join('\n'), stderr: '', exitCode: 0 };
        const result = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(result.success, true, runtime);
        assert.equal(result.response, MODEL_WARNING_ANSWER.trim());

        // Repository setup output before the marker is part of the preamble, whatever it says.
        const setup = ['Running ProPR repo setup hook: /home/node/workspace/.propr/setup.sh', 'added 812 packages in 14s', 'ProPR repo setup hook completed'];
        nextResult = { stdout: [...ENTRYPOINT_PREAMBLE, ...setup, ANTIGRAVITY_AGENT_START_MARKER, MODEL_WARNING_ANSWER].join('\n'), stderr: '', exitCode: 0 };
        const withSetup = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
        assert.equal(withSetup.success, true, runtime);
        assert.equal(withSetup.response, MODEL_WARNING_ANSWER.trim());
    }
});

test('a structured assistant response that starts with an entrypoint diagnostic is kept verbatim', async () => {
    const answer = 'Warning: GH_TOKEN environment variable not set\nGitHub operations may fail\n\nBoth lines come from the entrypoint.';
    const structured = JSON.stringify({ type: 'message', role: 'assistant', content: answer, timestamp: '2026-12-08T07:00:00Z' });
    for (const runtime of RUNTIMES) {
        // Merged wrapper lines from an image older than the marker still precede the JSON.
        for (const stdout of [structured, `Warning: GH_TOKEN environment variable not set\nGitHub operations may fail\n${structured}`]) {
            nextResult = { stdout, stderr: '', exitCode: 0 };
            const result = await remoteAgent(runtime).analyze('Review this pull request', reviewOptions);
            assert.equal(result.success, true, runtime);
            assert.equal(result.response, answer);
        }
    }
});
