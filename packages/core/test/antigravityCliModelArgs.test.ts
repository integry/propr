import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, test } from 'node:test';
import { ANTIGRAVITY_COMPATIBILITY_ALIASES, ANTIGRAVITY_COMPATIBILITY_ROUTES, ANTIGRAVITY_MODELS, REASONING_LEVELS, type ModelReasoningLevel } from '@propr/shared';
import { antigravityCliModelArgs, toAntigravityCliModelId } from '../src/agents/impl/antigravityModelIds.js';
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
const PINNED_VERSION = '1.5.15';
const fixture = (name: string) => fs.readFileSync(new URL(`../../../test/fixtures/antigravity/agy-${PINNED_VERSION}-${name}`, import.meta.url), 'utf8');
const help = fixture('help.txt');
// The model IDs built into the pinned agy binary, recorded offline with
// scripts/record-antigravity-model-ids.mjs (`agy models` needs sign-in). This
// is the CLI's own catalog, independent of ProPR's model-ID conversion.
const modelIdsFixture = fixture('model-ids.txt');
const cliModelIds = new Set(modelIdsFixture.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')));
// Catalog models whose CLI ID the pinned binary does not list. The CLI has a
// GPT-OSS 120B model (MODEL_OPENAI_GPT_OSS_120B_MEDIUM) but no built-in ID for
// it, so only a signed-in `agy models` can confirm `gpt-oss-120b`.
const NOT_IN_BUILT_IN_CATALOG = new Set(['gpt-oss-120b']);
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
    assert.deepEqual([...cliEfforts], ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('the recorded model catalog is from the pinned agy binary and lists its effort variants', () => {
    assert.match(modelIdsFixture, new RegExp(`^# Model IDs built into Antigravity CLI ${PINNED_VERSION.replace(/\./g, '\\.')} `), 'Re-record with scripts/record-antigravity-model-ids.mjs for the new pin');
    for (const id of ['gemini-3.8-flash-medium', 'gemini-4-neon-xhigh', 'claude-opus-5-5-high']) assert.ok(cliModelIds.has(id), id);
    // The pinned CLI has no Gemini 4 Carbon above High and no Claude at XHigh.
    assert.equal(cliModelIds.has('gemini-4-carbon-xhigh'), false);
    assert.equal(cliModelIds.has('claude-opus-5-5-xhigh'), false);
});

test('every catalog model launches as its base model plus a valid, non-empty --effort', () => {
    const requests: Array<ModelReasoningLevel | undefined> = [undefined, ...REASONING_LEVELS];
    for (const model of ANTIGRAVITY_MODELS) {
        for (const saved of [model.id, `antigravity:${model.id}`]) {
            for (const requested of requests) {
                const context = `${saved} @ ${requested ?? 'default'}`;
                const args = antigravityCliModelArgs(saved, requested);
                for (const flag of args.filter(arg => arg.startsWith('--'))) {
                    assert.ok(helpFlags.has(flag), `${context}: ${flag} is not an agy ${PINNED_VERSION} flag`);
                }
                const { model: cliModel, effort } = assertCliContract(args, context);
                assert.ok(cliModel, `${context}: catalog models are always selected explicitly`);
                assertInCliCatalog(cliModel, effort, context);
                // The reported identity (matched against the stream's init model)
                // is the same base and effort the launch requested, and a CLI model ID.
                const identity = toAntigravityCliModelId(saved, requested);
                if (!NOT_IN_BUILT_IN_CATALOG.has(cliModel)) {
                    assert.ok(cliModelIds.has(identity), `${context}: agy ${PINNED_VERSION} does not list the reported identity ${identity}`);
                }
                assert.equal(effort ? `${cliModel}-${effort}` : cliModel, effort ? identity : identity.replace(EFFORT_SUFFIX, ''), context);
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

test('Gemini 3.8 Flash at medium launches as --model gemini-3.8-flash --effort medium', () => {
    // Regression: agy 1.5.15 rejected `--model "gemini-3.8-flash-medium" --effort ""`.
    assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-3.8-flash', 'medium'), ['--model', 'gemini-3.8-flash', '--effort', 'medium']);
    assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-3.8-flash'), ['--model', 'gemini-3.8-flash', '--effort', 'medium']);
    assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-3.8-flash', 'auto'), ['--model', 'gemini-3.8-flash', '--effort', 'medium']);
    // Retired and effort-suffixed saved selections keep their effort.
    assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-3.7-flash-high'), ['--model', 'gemini-3.8-flash', '--effort', 'high']);
    assert.deepEqual(antigravityCliModelArgs('antigravity:antigravity-claude-opus-5.5', 'high'), ['--model', 'claude-opus-5-5', '--effort', 'high']);
    // Unsupported requests step down to the closest offered level.
    assert.deepEqual(antigravityCliModelArgs('antigravity-gemini-4-carbon', 'xhigh'), ['--model', 'gemini-4-carbon', '--effort', 'high']);
});

test('single-level and custom models omit --effort instead of passing it empty', () => {
    assert.deepEqual(antigravityCliModelArgs('antigravity-gpt-oss-120b', 'high'), ['--model', 'gpt-oss-120b']);
    assert.deepEqual(antigravityCliModelArgs('custom-preview-model', 'high'), ['--model', 'custom-preview-model']);
    assert.deepEqual(antigravityCliModelArgs('antigravity:custom-preview-model'), ['--model', 'custom-preview-model']);
});

function createAgent(): AntigravityAgent {
    const config: AgentConfig = {
        id: 'antigravity-contract', type: 'antigravity', alias: 'antigravity', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/tmp/propr-antigravity-contract-gemini',
        supportedModels: ANTIGRAVITY_MODELS.map(model => model.id), defaultModel: 'antigravity-gemini-3.8-flash',
    };
    return new AntigravityAgent(config);
}

type RunSpecBuilder = { buildRunSpec(params: Record<string, unknown>): AgentRunSpec };

test('every Antigravity launch path passes the base model and a separate --effort', () => {
    const agent = createAgent() as unknown as RunSpecBuilder;
    const base = { worktreePath: '/tmp/worktree', githubToken: 'token', issueNumber: 7, modelName: 'antigravity-gemini-3.8-flash', reasoningLevel: 'medium' };
    const paths: Record<string, Record<string, unknown>> = {
        'implementation / follow-up': { ...base, streamOutput: true },
        'native goal launch': { ...base, executionMode: 'goal', nativeGoalLaunch: true },
        'native goal resume': { ...base, executionMode: 'goal', resumeConversationId: 'conversation-1' },
        'review / analysis': { ...base, issueNumber: 0, executionType: 'analysis' },
        'context scout': { ...base, issueNumber: 0, readOnlyWorkspace: true, repositoryInspection: true },
    };
    for (const [name, params] of Object.entries(paths)) {
        const args = renderDockerRunArgs(agent.buildRunSpec(params));
        const { model, effort } = assertCliContract(args, name);
        assertInCliCatalog(model ?? '', effort, name);
        assert.equal(model, 'gemini-3.8-flash', name);
        assert.equal(effort, 'medium', name);
        assert.equal(args.includes('gemini-3.8-flash-medium'), false, `${name}: no effort-suffixed model ID`);
    }
});
