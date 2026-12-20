import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ANTIGRAVITY_COMPATIBILITY_ALIASES, ANTIGRAVITY_COMPATIBILITY_ROUTES, ANTIGRAVITY_MODELS, REASONING_LEVELS, type ModelInfo, type ModelReasoningLevel } from '@propr/shared';
import { antigravityCliModelArgs, antigravityRequestedCliModel, toAntigravityCliModelId } from '../src/agents/impl/antigravityModelIds.js';
import { AntigravityAgent } from '../src/agents/impl/AntigravityAgent.js';
import { renderDockerRunArgs } from '../src/agents/runtime/dockerRunArgs.js';
import type { AgentRunSpec } from '../src/agents/runtime/types.js';
import type { AgentConfig } from '../src/agents/types.js';
import { AGENT_DEFAULT_VERSIONS } from '../src/agents/version/types.js';
import { db } from '../src/db/connection.js';

after(async () => {
    await db.destroy();
});

// `agy --help` of the pinned CLI, recorded offline.
const PINNED_VERSION = '1.6.1';
const fixture = (name: string) => fs.readFileSync(new URL(`../../../test/fixtures/antigravity/agy-${PINNED_VERSION}-${name}`, import.meta.url), 'utf8');
const help = fixture('help.txt');
// The model IDs built into the pinned agy binary, recorded offline with
// scripts/record-antigravity-model-ids.mjs (`agy models` needs sign-in). This
// is the CLI's own catalog, independent of ProPR's model-ID conversion.
const modelIdsFixture = fixture('model-ids.txt');
const cliModelIds = new Set(modelIdsFixture.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')));
test('pinned Antigravity catalog contains 58 distinct built-in model IDs', () => {
    assert.equal(cliModelIds.size, 58);
});

// Catalog models whose CLI ID the pinned binary does not list. The CLI has a
// GPT-OSS 120B model (MODEL_OPENAI_GPT_OSS_120B_MEDIUM) but no built-in ID for
// it, so only a signed-in `agy models` can confirm `gpt-oss-120b`. Helium is
// documented independently: https://antigravity.google/docs/cli/headless/#select-a-model-effort-or-agent
const NOT_IN_BUILT_IN_CATALOG = new Set(['gpt-oss-120b', 'gemini-helium']);
const DOCUMENTED_HELIUM_IDS = new Set(['gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh']);
const helpFlags = new Set([...help.matchAll(/^\s+(--[a-z-]+)\s/gm)].map(match => match[1]));
const effortLine = help.split('\n').find(line => /^\s+--effort\s/.test(line));
const cliEfforts = new Set(effortLine?.match(/\(([a-z|]+)\)/)?.[1].split('|') ?? []);
const EFFORT_SUFFIX = new RegExp(`-(${[...cliEfforts].join('|')})$`);

function assertCliContract(args: readonly string[], context: string): { model?: string; effort?: string } {
    const modelIndex = args.indexOf('--model');
    const effortIndex = args.indexOf('--effort');
    const model = modelIndex >= 0 ? args[modelIndex + 1] : undefined;
    const effort = effortIndex >= 0 ? args[effortIndex + 1] : undefined;
    if (modelIndex >= 0) {
        assert.ok(model, `${context}: --model needs a value`);
        assert.doesNotMatch(model, EFFORT_SUFFIX, `${context}: agy ${PINNED_VERSION} rejects effort-suffixed model IDs`);
        assert.doesNotMatch(model, /^antigravity[-:]/, `${context}: ProPR namespaces never reach agy`);
    }
    if (effortIndex >= 0) {
        assert.ok(effort, `${context}: --effort must never be empty`);
        assert.ok(cliEfforts.has(effort), `${context}: --effort ${effort} is not one of ${[...cliEfforts].join('|')}`);
        assert.ok(modelIndex >= 0, `${context}: --effort without --model resolves against the default model`);
    }
    return { model, effort };
}

/** The pinned CLI's catalog must offer the selected model at the selected effort. */
function assertInCliCatalog(model: string, effort: string | undefined, context: string): void {
    if (model === 'gemini-helium') {
        assert.ok(DOCUMENTED_HELIUM_IDS.has(`${model}-${effort}`), `${context}: no documented Helium ID for ${effort}`);
    }
    if (NOT_IN_BUILT_IN_CATALOG.has(model)) {
        assert.equal(cliModelIds.has(model), false, `${context}: agy ${PINNED_VERSION} now lists ${model}; drop it from NOT_IN_BUILT_IN_CATALOG`);
        return;
    }
    if (effort) {
        // `--model <base> --effort <level>` resolves to the variant `<base>-<level>`.
        assert.ok(cliModelIds.has(`${model}-${effort}`), `${context}: agy ${PINNED_VERSION} has no ${model}-${effort} model`);
    } else {
        // A base name without --effort runs at that model's default level.
        const variants = [...cliEfforts].filter(level => cliModelIds.has(`${model}-${level}`));
        assert.ok(cliModelIds.has(model) || variants.length > 0, `${context}: agy ${PINNED_VERSION} has no ${model} model`);
    }
}

test('the recorded agy help is for the pinned Antigravity CLI and documents --model and --effort', () => {
    assert.equal(AGENT_DEFAULT_VERSIONS.antigravity, PINNED_VERSION, 'Re-record agy --help for the new pin and recheck the --model/--effort contract');
    assert.ok(helpFlags.has('--model'));
    assert.ok(helpFlags.has('--effort'));
    // 1.5.27 adds `none`; ProPR never passes it (its Antigravity levels start at low).
    assert.deepEqual([...cliEfforts], ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('the recorded model catalog is from the pinned agy binary and lists its effort variants', () => {
    assert.ok(modelIdsFixture.startsWith(`# Model IDs built into Antigravity CLI ${PINNED_VERSION} `), 'Re-record with scripts/record-antigravity-model-ids.mjs for the new pin');
    for (const id of ['gemini-3.8-flash-medium', 'gemini-4-neon-xhigh', 'claude-opus-5-5-high']) assert.ok(cliModelIds.has(id), id);
    // The pinned CLI has no Gemini 4 Carbon above High and no Claude at XHigh.
    assert.equal(cliModelIds.has('gemini-4-carbon-xhigh'), false);
    assert.equal(cliModelIds.has('claude-opus-5-5-xhigh'), false);
});

// A catalog in which Claude Opus 5.5 declares `--effort` support, to check
// the effort-capable launch form without changing the shipped catalog.
const OPUS = 'antigravity-claude-opus-5.5';
const withEffortModel = (id: string): ModelInfo[] => ANTIGRAVITY_MODELS.map(model => model.id === id ? { ...model, cliEffort: true } : model);

test('only Helium opts into documented --effort; existing catalog launches are unchanged', () => {
    assert.deepEqual(ANTIGRAVITY_MODELS.filter(model => model.cliEffort).map(model => model.id), ['antigravity-gemini-helium']);
});

test('every catalog model launches as its base model, with --effort only when the catalog declares it', () => {
    const requests: Array<ModelReasoningLevel | undefined> = [undefined, ...REASONING_LEVELS];
    for (const model of ANTIGRAVITY_MODELS) {
        // Each model as shipped, and as if it declared `--effort` support.
        for (const catalog of [ANTIGRAVITY_MODELS, withEffortModel(model.id)]) {
            const declared = catalog.find(candidate => candidate.id === model.id)!.cliEffort === true;
            for (const saved of [model.id, `antigravity:${model.id}`]) {
                for (const requested of requests) {
                    const context = `${saved} @ ${requested ?? 'default'}${declared ? ' (declares --effort)' : ''}`;
                    const args = antigravityCliModelArgs(saved, requested, catalog);
                    for (const flag of args.filter(arg => arg.startsWith('--'))) {
                        assert.ok(helpFlags.has(flag), `${context}: ${flag} is not an agy ${PINNED_VERSION} flag`);
                    }
                    const { model: cliModel, effort } = assertCliContract(args, context);
                    assert.ok(cliModel, `${context}: catalog models are always selected explicitly`);
                    assertInCliCatalog(cliModel, effort, context);
                    if (!declared) assert.equal(effort, undefined, `${context}: undeclared models never get --effort`);
                    // The identity checked against the run's reported model is
                    // exactly what was launched: `<base>-<effort>` or the bare base.
                    assert.equal(antigravityRequestedCliModel(saved, requested, catalog), effort ? `${cliModel}-${effort}` : cliModel, context);
                    // The effort-qualified identity agy reports is a CLI model ID.
                    const identity = toAntigravityCliModelId(saved, requested);
                    if (!NOT_IN_BUILT_IN_CATALOG.has(cliModel)) {
                        assert.ok(cliModelIds.has(identity), `${context}: agy ${PINNED_VERSION} does not list the reported identity ${identity}`);
                    }
                    assert.equal(identity.replace(EFFORT_SUFFIX, ''), cliModel, context);
                }
            }
        }
    }
});

test('saved selections of retired and effort-suffixed models launch as a model the pinned CLI lists', () => {
    // Short aliases (`antigravity-flash38-low`) resolve to these IDs before launch.
    const saved = new Set([...Object.keys(ANTIGRAVITY_COMPATIBILITY_ROUTES), ...Object.values(ANTIGRAVITY_COMPATIBILITY_ALIASES)]);
    assert.ok(saved.size > 0);
    for (const selection of saved) {
        for (const requested of [undefined, 'high'] as const) {
            const context = `${selection} @ ${requested ?? 'saved'}`;
            const { model, effort } = assertCliContract(antigravityCliModelArgs(selection, requested), context);
            assert.ok(model, `${context}: saved selections route to a catalog model`);
            assertInCliCatalog(model, effort, context);
        }
    }
});

test('retired Gemini 3.8 Flash selections launch as --model gemini-4-hydrogen with no --effort', () => {
    // Regressions: agy 1.5.15 rejected `--model "gemini-3.8-flash-medium" --effort ""`
    // as an unknown model, and `--model gemini-3.8-flash --effort medium` with
    // "--effort is not supported for model". Gemini 3.8 Flash is discontinued,
    // so saved selections now run on Gemini 4 Hydrogen.
    for (const requested of [undefined, ...REASONING_LEVELS]) {
        assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-3.8-flash', requested), ['--model', 'gemini-4-hydrogen'], requested ?? 'default');
    }
    assert.deepEqual(antigravityCliModelArgs('antigravity:antigravity-gemini-3.8-flash', 'high'), ['--model', 'gemini-4-hydrogen']);
    // Older retired and effort-suffixed saved selections run on the base model too.
    assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-3.7-flash-high'), ['--model', 'gemini-4-hydrogen']);
    assert.equal(antigravityRequestedCliModel('antigravity-gemini-3.8-flash', 'medium'), 'gemini-4-hydrogen');
});

test('an effort-capable model launches as --model <base> --effort <level>', () => {
    const catalog = withEffortModel(OPUS);
    assert.deepEqual(antigravityCliModelArgs(OPUS, 'high', catalog), ['--model', 'claude-opus-5-5', '--effort', 'high']);
    assert.deepEqual(antigravityCliModelArgs(`antigravity:${OPUS}`, 'low', catalog), ['--model', 'claude-opus-5-5', '--effort', 'low']);
    assert.deepEqual(antigravityCliModelArgs(OPUS, undefined, catalog), ['--model', 'claude-opus-5-5', '--effort', 'medium']);
    assert.equal(antigravityRequestedCliModel(OPUS, 'high', catalog), 'claude-opus-5-5-high');
    // Unsupported requests step down to the closest offered level.
    assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-4-carbon', 'xhigh', withEffortModel('antigravity-gemini-4-carbon')), ['--model', 'gemini-4-carbon', '--effort', 'high']);
    // Without the declaration the same request omits --effort.
    assert.deepEqual(antigravityCliModelArgs(OPUS, 'high'), ['--model', 'claude-opus-5-5']);
});

test('single-level and custom models omit --effort instead of passing it empty', () => {
    assert.deepEqual(antigravityCliModelArgs('antigravity-gpt-oss-120b', 'high', withEffortModel('antigravity-gpt-oss-120b')), ['--model', 'gpt-oss-120b', '--effort', 'medium']);
    assert.deepEqual(antigravityCliModelArgs('antigravity-gpt-oss-120b', 'high'), ['--model', 'gpt-oss-120b']);
    assert.deepEqual(antigravityCliModelArgs('custom-preview-model', 'high'), ['--model', 'custom-preview-model']);
    assert.deepEqual(antigravityCliModelArgs('antigravity:custom-preview-model'), ['--model', 'custom-preview-model']);
});

function createAgent(): AntigravityAgent {
    const config: AgentConfig = {
        id: 'antigravity-contract', type: 'antigravity', alias: 'antigravity', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/tmp/propr-antigravity-contract-gemini',
        supportedModels: ANTIGRAVITY_MODELS.map(model => model.id), defaultModel: 'antigravity-gemini-4-hydrogen',
    };
    return new AntigravityAgent(config);
}

type RunSpecBuilder = { buildRunSpec(params: Record<string, unknown>): AgentRunSpec };

function launchPaths(modelName: string, reasoningLevel: ModelReasoningLevel): Record<string, Record<string, unknown>> {
    const base = { worktreePath: '/tmp/worktree', githubToken: 'token', issueNumber: 7, modelName, reasoningLevel };
    return {
        'implementation / follow-up': { ...base, streamOutput: true },
        'native goal launch': { ...base, executionMode: 'goal', nativeGoalLaunch: true },
        'native goal resume': { ...base, executionMode: 'goal', resumeConversationId: 'conversation-1' },
        'review / analysis': { ...base, issueNumber: 0, executionType: 'analysis' },
        'context scout': { ...base, issueNumber: 0, readOnlyWorkspace: true, repositoryInspection: true },
    };
}

test('every Antigravity launch path runs a saved Gemini 3.8 Flash selection as --model gemini-4-hydrogen with no --effort', () => {
    const agent = createAgent() as unknown as RunSpecBuilder;
    for (const [name, params] of Object.entries(launchPaths('antigravity-gemini-3.8-flash', 'medium'))) {
        const args = renderDockerRunArgs(agent.buildRunSpec(params));
        const { model, effort } = assertCliContract(args, name);
        assertInCliCatalog(model ?? '', effort, name);
        assert.equal(model, 'gemini-4-hydrogen', name);
        assert.equal(args.includes('--effort'), false, `${name}: Gemini 4 Hydrogen takes no --effort`);
        assert.equal(args.some(arg => arg.startsWith('gemini-3.8-flash')), false, `${name}: the retired Gemini 3.8 Flash is never launched`);
    }
});

test('every Antigravity launch path passes --effort for a model that declares it', () => {
    const agent = createAgent() as unknown as RunSpecBuilder;
    // buildRunSpec reads the shipped catalog; declare support on its entry for this test.
    const opus = ANTIGRAVITY_MODELS.find(model => model.id === OPUS)!;
    opus.cliEffort = true;
    try {
        for (const [name, params] of Object.entries(launchPaths(OPUS, 'high'))) {
            const args = renderDockerRunArgs(agent.buildRunSpec(params));
            const { model, effort } = assertCliContract(args, name);
            assertInCliCatalog(model ?? '', effort, name);
            assert.equal(model, 'claude-opus-5-5', name);
            assert.equal(effort, 'high', name);
        }
    } finally { delete opus.cliEffort; }
});

test('all launch paths forward Helium XHigh and guard the actual CLI version before passing a prompt', t => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'propr-helium-args-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixtureCli = join(dir, 'fixture-agy.sh');
    fs.writeFileSync(fixtureCli, '#!/bin/sh\nif [ "$1" = --version ]; then printf "%s\\n" "$FIXTURE_AGY_VERSION"; exit "${FIXTURE_AGY_VERSION_EXIT:-0}"; else printf "%s\\n" "$@"; /bin/cat; fi\n', { mode: 0o700 });
    const agent = createAgent() as unknown as RunSpecBuilder;
    for (const [name, params] of Object.entries(launchPaths('antigravity-gemini-helium', 'xhigh'))) {
        const rendered = renderDockerRunArgs(agent.buildRunSpec(params));
        assert.deepEqual(assertCliContract(rendered, name), { model: 'gemini-helium', effort: 'xhigh' });
        const shell = rendered.find(arg => arg.includes('exec agy'));
        assert.ok(shell?.includes('$(agy --version'), name);
        // Substitute both executable sites explicitly; never resolve a real CLI on the test host.
        const fixture = `/bin/sh ${JSON.stringify(fixtureCli)}`;
        const syntheticShell = shell.replace('$(agy --version', `$(${fixture} --version`).replace('exec agy ', `exec ${fixture} `);
        assert.doesNotMatch(syntheticShell, /(?:exec |\$\()agy /, name);
        const run = (version: string, versionExit = '0') => spawnSync('/bin/bash', ['-c', syntheticShell, 'propr-antigravity', '--model', 'gemini-helium', '--effort', 'xhigh'], {
            encoding: 'utf8', env: { PATH: dir, FIXTURE_AGY_VERSION: version, FIXTURE_AGY_VERSION_EXIT: versionExit }, input: 'fixture prompt.\n',
        });
        for (const version of ['1.5.32', '1.6.0', '1.6.1-beta', 'unknown', '']) {
            const rejected = run(version);
            assert.equal(rejected.status, 2, `${name}: ${version}: ${rejected.stderr} | ${rejected.stdout}`);
            assert.equal(rejected.stdout, '', name);
            assert.match(rejected.stderr, /requires Antigravity CLI 1\.6\.1 or later/);
        }
        const couldNotCheck = run('1.6.1', '1');
        assert.equal(couldNotCheck.status, 2, name);
        assert.equal(couldNotCheck.stdout, '', name);
        for (const version of ['1.6.1', 'v1.6.1+build.1', '1.7.0', '2.0.0']) {
            const launched = run(version);
            assert.equal(launched.status, 0, `${name}: ${launched.stderr}`);
            assert.match(launched.stdout, /--model\ngemini-helium\n--effort\nxhigh\nfixture prompt\./, name);
        }
    }
});
