import assert from 'node:assert/strict';
import { after, test as nodeTest } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { executeDockerCommand } from '../src/claude/docker/dockerExecutor.js';
import { createRequire } from 'node:module';
import { parseRepositoryWorkflow, loadRepositoryWorkflow, refineWorkflowPreviews, repositoryWorkflowPrompt } from '../src/workflow/repositoryWorkflow.js';
import type { ResolvedRepositoryWorkflow } from '../src/workflow/repositoryWorkflow.js';
import { reportsBlockers } from '../src/workflow/repositoryWorkflow.js';
import { BLOCKER_MARKER, BLOCKER_EXPLANATION_MAX_LENGTH, blockerReportPrompt, detectBlockerReport, parseBlockerReport } from '../src/workflow/blockerReport.js';
import { buildWorkflowWrapper, WorkflowMarkerCollector, WORKFLOW_MARKER_TEMPLATE, WORKFLOW_WRAPPER_MAX_BYTES, executeWithRepositoryWorkflow, repositoryWorkflowExecution, captureWorkflowMarkers, REPOSITORY_VALIDATION_REPORT_MAX_LENGTH, withWorkflowExecutionDeadline } from '../src/workflow/workflowExecution.js';
import { AntigravityGoalStream } from '../src/agents/impl/antigravityGoalStream.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { generateCompletionComment } from '../src/utils/github/logFiles.js';
import { closeConnection } from '../src/db/connection.js';
import { MAX_PROVIDER_OUTPUT_BYTES } from '../src/agents/impl/utils/boundedProviderOutput.js';
import { wrapDockerRunArgsWithRepoSetup } from '../src/claude/docker/repoSetupWrapper.js';

/** Feed raw transport stderr through the same capture the Docker executor uses. */
function observeStderr(stderr: string, chunks = [stderr]): void {
    const context = repositoryWorkflowExecution.getStore()!;
    const capture = captureWorkflowMarkers([context.marker])!;
    for (const chunk of chunks.slice(0, -1)) capture.append(chunk);
    capture.finish(chunks.at(-1)!);
}

// Many tests spawn real Bash wrappers. A per-test bound names a stuck test
// instead of letting the whole file run into the suite's per-file timeout.
const TEST_TIMEOUT_MS = 60_000;
const test = (name: string, fn: () => unknown) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, fn);

// logFiles loads the SQLite connection, which otherwise keeps the test process alive.
after(async () => {
    await closeConnection();
});

const policy = (source = '{}'): ResolvedRepositoryWorkflow => ({
    revision: 'base-commit', fileRevision: 'blob', baseBranch: 'release', config: parseRepositoryWorkflow(source),
    timeoutMs: 1000, maxParallelTasks: 2,
});

test('rejects malformed and privilege-expanding policy with actionable field errors', () => {
    for (const source of [
        'null', '~', '[]', 'hooks: nope', 'hooks: { before_run: 1 }', 'hooks: { timeout_ms: 0 }',
        'hooks: { before_run: echo, before_run: other }', 'validation: npm test', 'validation: [null]',
        'previews: { types: [audio] }', 'previews: { types: [image, image] }',
        'limits: { max_parallel_tasks: 1.5 }', 'limits: { max_parallel_tasks: 0 }',
        'credentials: secret', 'network: host', 'mounts: [/etc]', 'hooks: { env: {} }',
        'instructions: /etc/passwd', 'instructions: ../secrets', 'instructions: .propr/../secrets',
        'instructions: "C:\\\\secrets"', 'instructions: ./test.md', 'instructions: a//b',
        'instructions: !custom file.md', 'validation: [&a npm, *a]',
    ]) assert.throws(() => parseRepositoryWorkflow(source), /Invalid .propr\/workflow.yml/, source);
    assert.deepEqual(parseRepositoryWorkflow('{}'), {});
    // A scaffold with every section commented out is the empty policy, not an error.
    for (const empty of ['', '\n', '# yaml-language-server: $schema=x\n# hooks:\n#   before_run: npm ci\n', '---\n# nothing\n']) {
        assert.deepEqual(parseRepositoryWorkflow(empty), {}, JSON.stringify(empty));
    }
    assert.throws(() => parseRepositoryWorkflow('a'.repeat(128 * 1024 + 1)), /exceeds 128 KiB/);
});

test('validates the network block: mode and allowlist hostnames', () => {
    assert.deepEqual(parseRepositoryWorkflow('network:\n  mode: restricted\n  allow:\n    - "registry.npmjs.org"\n    - "*.internal.example.com"\n').network,
        { mode: 'restricted', allow: ['registry.npmjs.org', '*.internal.example.com'] });
    assert.deepEqual(parseRepositoryWorkflow('network: { mode: open }').network, { mode: 'open' });
    assert.deepEqual(parseRepositoryWorkflow('network: { allow: ["git.example.com:8443", "10.0.0.5"] }').network, { allow: ['git.example.com:8443', '10.0.0.5'] });
    for (const [source, message] of [
        ['network: { mode: closed }', /network\.mode must be "open" or "restricted"/],
        ['network: { mode: restricted, proxy: x }', /unknown field network\.proxy/],
        ['network: { allow: registry.npmjs.org }', /network\.allow must be an array/],
        ['network: { allow: ["*"] }', /network\.allow\[0\]/],
        ['network: { allow: ["*.com"] }', /network\.allow\[0\]/],
        ['network: { allow: ["ok.example.com", "bad host.example.com"] }', /network\.allow\[1\]/],
        ['network: { allow: ["example.com:70000"] }', /invalid port/],
        ['network: []', /network must be a mapping/],
    ] as const) assert.throws(() => parseRepositoryWorkflow(source), message, source);
});

test('pins branch-specific policy and instructions to the same base revision and caps instance limits', async () => {
    const reads: string[] = [];
    const source = {
        resolveRevision: async (branch: string) => `${branch}-sha`,
        readFile: async (file: string, revision: string) => {
            reads.push(`${revision}:${file}`);
            return { sha: 'blob-sha', content: file.endsWith('.yml')
                ? 'instructions: .propr/instructions.md\nvalidation: [npm test]\nhooks: { timeout_ms: 999999 }\nlimits: { max_parallel_tasks: 100 }'
                : `Instructions from ${revision}` };
        },
    };
    const workflow = await loadRepositoryWorkflow(source, 'release/v2', { maxParallelTasks: 3, timeoutMs: 500 });
    assert.equal(workflow?.maxParallelTasks, 3);
    assert.equal(workflow?.timeoutMs, 500);
    assert.equal(workflow?.fileRevision, 'blob-sha');
    assert.deepEqual(reads, ['release/v2-sha:.propr/workflow.yml', 'release/v2-sha:.propr/instructions.md']);
    assert.match(repositoryWorkflowPrompt(workflow), /Instructions from release\/v2-sha/);
    assert.match(repositoryWorkflowPrompt(workflow), /npm test/);
    assert.equal((await loadRepositoryWorkflow(source, 'main', { maxParallelTasks: 1 }))?.instructionText, 'Instructions from main-sha');
    assert.equal(await loadRepositoryWorkflow({ ...source, readFile: async () => null }, 'main', { maxParallelTasks: 5 }), undefined);
    await assert.rejects(loadRepositoryWorkflow({ ...source, readFile: async file => file.endsWith('.yml') ? { content: 'instructions: missing.md', sha: 'blob' } : null }, 'main', { maxParallelTasks: 5 }), /missing.md.*does not exist/);
});

test('preview refinements cannot enable disabled types or discard instance instructions and capacity', () => {
    const workflow = policy('previews: { types: [image, video], instructions: "Capture settings" }');
    const defaults = { enabled: false, types: ['image' as const], instructions: 'Instance instructions' };
    const merged = refineWorkflowPreviews(defaults, workflow);
    assert.equal(merged.enabled, false);
    assert.deepEqual(merged.types, ['image']);
    assert.equal(merged.instructions, 'Instance instructions\n\nCapture settings');
    assert.equal(refineWorkflowPreviews({ ...defaults, enabled: true }, policy('previews: { types: [video] }')).enabled, false);
});

test('workflow preview types also bound explicitly requested types', () => {
    const settings = { enabled: true, types: ['image' as const] };
    assert.equal(refineWorkflowPreviews(settings, policy('previews: { instructions: "x" }')).requestableTypes, undefined);
    assert.deepEqual(refineWorkflowPreviews(settings, policy('previews: { types: [image] }')).requestableTypes, ['image']);
    assert.deepEqual(refineWorkflowPreviews(settings, policy('previews: { types: [image, video] }')).requestableTypes, ['image', 'video']);
    assert.deepEqual(refineWorkflowPreviews({ ...settings, requestableTypes: ['image'] }, policy('previews: { types: [image, video] }')).requestableTypes, ['image']);
});

test('published editor schema agrees with runtime on supported fields and rejects extra privileges', async () => {
    const require = createRequire(import.meta.url);
    const Ajv = require('ajv');
    const schema = JSON.parse(await readFile(new URL('../../../docs/static/schemas/repository-workflow.schema.json', import.meta.url), 'utf8'));
    const validate = new Ajv().compile(schema);
    for (const candidate of [
        {}, { hooks: { timeout_ms: 4, before_run: 'npm test' } }, { instructions: '.propr/instructions.md' },
        { limits: { max_parallel_tasks: 8 }, previews: { types: [] }, validation: ['echo ok'] },
        { limits: { max_cost_usd: 5 } }, { limits: { max_cost_usd: 2.5, max_parallel_tasks: 2 } }, { limits: { max_cost_usd: 0 } },
        { limits: { max_cost: 5 } },
        { network: { mode: 'restricted', allow: ['registry.npmjs.org', '*.internal.example.com', 'git.example.com:8443'] } }, { network: { mode: 'open' } }, { network: {} },
        { network: { mode: 'closed' } }, { network: { allow: ['*'] } }, { network: { allow: ['*.com'] } }, { network: { allow: 'registry.npmjs.org' } }, { network: { proxy: 'x' } },
        // Hostname entries the runtime rejects are flagged in the editor too.
        ...['example', 'localhost', '-bad.example.com', 'bad-.example.com', 'example.com:70000', 'example.com:0', 'a*.example.com', 'bad_host.example.com',
            'example..com', `${'a'.repeat(64)}.example.com`, '[::1]:70000', ':::'].map(entry => ({ network: { allow: [entry] } })),
        ...['10.0.0.5', '[::1]:8080', 'fe80::1', 'Example.COM.', 'example.com:65535', '*.example.com:8443', ' registry.example.com '].map(entry => ({ network: { allow: [entry] } })),
        { auto_merge: { require_up_to_date: true, max_branch_updates_per_hour: 3 } }, { auto_merge: { require_up_to_date: false } },
        { auto_merge: { require_up_to_date: true, update_before_ci: true } }, { auto_merge: { update_before_ci: false } }, { auto_merge: { update_before_ci: "yes" } },
        { auto_merge: { require_up_to_date: 'yes' } }, { auto_merge: { max_branch_updates_per_hour: 0 } }, { auto_merge: { max_branch_updates_per_hour: 31 } },
        { auto_merge: { max_branch_updates_per_hour: 2.5 } },
        { on_blocker: 'report' }, { on_blocker: 'continue' }, { on_blocker: 'stop' }, { on_blocker: true }, { on_blocker: null },
        { review: {} }, { review: { risk_paths: [] } }, { review: { risk_paths: ['src/billing/**', 'infra', '**/*.sql'] } },
        { review: null }, { review: { risk_paths: 'infra/**' } }, { review: { risk_paths: [''] } }, { review: { risk_paths: ['  '] } },
        { review: { risk_paths: ['../outside'] } }, { review: { risk_paths: ['a/../b'] } }, { review: { risk_paths: ['a\u0000b'] } },
        { review: { risk_paths: [7] } }, { review: { risk_paths: Array.from({ length: 201 }, (_, index) => `p${index}`) } }, { review: { paths: [] } },
        { network: 'host' }, { hooks: { timeout_ms: -1 } }, { instructions: '../oops' }, { instructions: 'a//b' },
        { validation: [null] }, { limits: { max_parallel_tasks: 1.5 } }, { previews: { types: ['image', 'image'] } },
        // Path checks must cross embedded newlines like the runtime check does.
        { instructions: 'docs\n../secret' }, { instructions: 'docs\nsub\\file' }, { instructions: 'docs\n/abs' }, { instructions: 'docs\nx/' },
        { instructions: 'docs\nnotes.md' }, { instructions: '   ' }, { instructions: 'a\u0000b' },
    ]) {
        let accepted = true;
        try { parseRepositoryWorkflow(JSON.stringify(candidate)); } catch { accepted = false; }
        assert.equal(validate(candidate), accepted, JSON.stringify(candidate));
    }
});

test('review.risk_paths accepts protected_paths-style globs and rejects what that key rejects', () => {
    assert.deepEqual(parseRepositoryWorkflow('review:\n  risk_paths:\n    - "src/billing/**"\n    - infra'), { review: { risk_paths: ['src/billing/**', 'infra'] } });
    assert.deepEqual(parseRepositoryWorkflow('review: {}'), { review: {} });
    for (const [source, message] of [
        ['review: true', /review must be a mapping/],
        ['review: { risk: [] }', /unknown field review\.risk/],
        ['review: { risk_paths: infra }', /review\.risk_paths must be an array of at most 200 globs/],
        ['review: { risk_paths: ["../x"] }', /review\.risk_paths\[0\] must not contain '\.\.' segments/],
        ['review: { risk_paths: ["ok", ""] }', /review\.risk_paths\[1\] must be a nonempty string/],
        ['review: { risk_paths: ["[z-a]"] }', /review\.risk_paths\[0\] is not a valid glob/],
    ] as const) assert.throws(() => parseRepositoryWorkflow(source), message, source);
    // auto_merge keeps its own messages after the shared glob-list validation.
    assert.throws(() => parseRepositoryWorkflow('auto_merge: { protected_paths: ["../x"] }'), /auto_merge\.protected_paths\[0\] must not contain/);
});

test('on_blocker accepts continue or report and only report adds the blocker instructions', () => {
    assert.deepEqual(parseRepositoryWorkflow('on_blocker: report'), { on_blocker: 'report' });
    assert.deepEqual(parseRepositoryWorkflow('on_blocker: continue'), { on_blocker: 'continue' });
    for (const source of ['on_blocker: stop', 'on_blocker: true', 'on_blocker: [report]', 'on_blocker: ~']) {
        assert.throws(() => parseRepositoryWorkflow(source), /on_blocker must be "continue" or "report"/, source);
    }
    const base = 'validation: [npm test]';
    const unchanged = repositoryWorkflowPrompt(policy(base));
    // Absent or `continue`: the prompt is byte-for-byte what it was.
    assert.equal(repositoryWorkflowPrompt(policy(`${base}\non_blocker: continue`)), unchanged);
    assert.ok(!unchanged.includes(BLOCKER_MARKER));
    assert.equal(reportsBlockers(policy(base)), false);
    assert.equal(reportsBlockers(policy('on_blocker: continue')), false);
    assert.equal(reportsBlockers(undefined), false);
    const reporting = policy(`${base}\non_blocker: report`);
    assert.equal(reportsBlockers(reporting), true);
    assert.equal(repositoryWorkflowPrompt(reporting), `${unchanged}\n\n${blockerReportPrompt()}`);
    assert.match(blockerReportPrompt(), /do not deliver a reduced, partial or placeholder version/);
    assert.match(blockerReportPrompt(), /without partial changes/);
    assert.ok(blockerReportPrompt().includes(BLOCKER_MARKER));
});

test('blocker marker is read from the final message only when it starts a top-level line', () => {
    assert.deepEqual(parseBlockerReport(`I looked into it.\n\n${BLOCKER_MARKER} The API key is missing.\nA sandbox key is needed.`), {
        explanation: 'The API key is missing.\nA sandbox key is needed.',
    });
    assert.deepEqual(parseBlockerReport(`${BLOCKER_MARKER}\n\nNo access to the database.`), { explanation: 'No access to the database.' });
    assert.deepEqual(parseBlockerReport(`  ${BLOCKER_MARKER} Indented by two spaces.`), { explanation: 'Indented by two spaces.' });
    assert.deepEqual(parseBlockerReport(BLOCKER_MARKER), { explanation: 'The agent reported a blocker without an explanation.' });
    // The last top-level marker wins.
    assert.deepEqual(parseBlockerReport(`${BLOCKER_MARKER} first\n${BLOCKER_MARKER} second`), { explanation: 'second' });

    for (const absent of [
        null, undefined, '', 'Implemented the change and added tests.',
        // Quoted, tool or file text never counts.
        `The prompt says to end with \`${BLOCKER_MARKER}\` when blocked; I was not blocked.`,
        `\`\`\`\n${BLOCKER_MARKER} printed by a tool\n\`\`\``,
        `~~~text\n${BLOCKER_MARKER} from a file\n~~~\nDone.`,
        `> ${BLOCKER_MARKER} quoted from the issue`,
        `    ${BLOCKER_MARKER} indented code block`,
        `- ${BLOCKER_MARKER} inside a list item`,
        `Output: ${BLOCKER_MARKER} nope`,
        'propr_blocked: lower case is not the marker',
    ]) assert.equal(parseBlockerReport(absent), null, JSON.stringify(absent));
    // A fence that never closes hides everything after it.
    assert.equal(parseBlockerReport(`\`\`\`\n${BLOCKER_MARKER} still code`), null);
    // A marker after a closed fence still counts.
    assert.deepEqual(parseBlockerReport(`\`\`\`\nlog\n\`\`\`\n${BLOCKER_MARKER} Real blocker.`), { explanation: 'Real blocker.' });
});

test('a blocker marker inside a list item continuation or nested container is not a blocker', () => {
    for (const absent of [
        // The reported case: an example quoted on a bullet's continuation line, then completed work.
        `- Example diagnostic:\n  ${BLOCKER_MARKER} Missing credentials.\n\nImplemented and verified the fix.`,
        `* Example:\n\n  ${BLOCKER_MARKER} after a blank line, still inside the item`,
        `1. First step\n   ${BLOCKER_MARKER} continuation of an ordered item`,
        `2) Step\n\n   ${BLOCKER_MARKER} continuation of a parenthesised ordered item`,
        `- Outer\n  - Nested\n    ${BLOCKER_MARKER} nested item continuation`,
        `- Outer\n  > ${BLOCKER_MARKER} quote inside the item`,
        `- Outer\n  \`\`\`\n  ${BLOCKER_MARKER} fenced inside the item\n  \`\`\`\nDone.`,
        `-   Wide item\n    ${BLOCKER_MARKER} continuation at the wider content column`,
        `- Tab item\n\t${BLOCKER_MARKER} tab-indented continuation`,
        `- ~~~text\n  ${BLOCKER_MARKER} inside a fence opened on the item line\n  ~~~\nDone.`,
        `- ~~~text\n  log\n  ~~~\n- next\n  ${BLOCKER_MARKER} continuation after the item fence`,
    ]) assert.equal(parseBlockerReport(absent), null, JSON.stringify(absent));

    // A top-level line after the list ends it, so a real blocker still counts.
    assert.deepEqual(parseBlockerReport(`- Checked the config\n- Checked the docs\n\n${BLOCKER_MARKER} The API key is missing.`), { explanation: 'The API key is missing.' });
    assert.deepEqual(parseBlockerReport(`- Checked the config\n${BLOCKER_MARKER} No sandbox.`), { explanation: 'No sandbox.' });
    assert.deepEqual(parseBlockerReport(`1. Tried it\n\n ${BLOCKER_MARKER} Indented less than the item content.`), { explanation: 'Indented less than the item content.' });
    // A fence opened on the list-marker line is tracked, so its closing delimiter does not open a new fence.
    assert.deepEqual(parseBlockerReport(`- ~~~text\n  diagnostic output\n  ~~~\n\n${BLOCKER_MARKER} Missing credentials.`), { explanation: 'Missing credentials.' });
    assert.deepEqual(parseBlockerReport(`1. \`\`\`\n   log\n   \`\`\`\n${BLOCKER_MARKER} Ordered item fence.`), { explanation: 'Ordered item fence.' });
    assert.deepEqual(parseBlockerReport(`- Outer\n  - ~~~\n    log\n    ~~~\n${BLOCKER_MARKER} Nested item fence.`), { explanation: 'Nested item fence.' });
    assert.deepEqual(parseBlockerReport(`- - ~~~\n    log\n    ~~~\n${BLOCKER_MARKER} Same-line nested item fence.`), { explanation: 'Same-line nested item fence.' });
    // A fence inside an item ends with the item, so an unclosed one does not hide a later top-level marker.
    assert.deepEqual(parseBlockerReport(`- ~~~\n  log\n${BLOCKER_MARKER} Item ended.`), { explanation: 'Item ended.' });
    // A list after the marker does not hide it: the explanation keeps the list.
    assert.deepEqual(parseBlockerReport(`${BLOCKER_MARKER} Needed:\n- a key\n- a sandbox`), { explanation: 'Needed:\n- a key\n- a sandbox' });
});

test('blocker explanations are redacted and bounded; detection needs the option and a normal end', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const redacted = parseBlockerReport(`${BLOCKER_MARKER} Token ${token} was rejected.`)!;
    assert.ok(!redacted.explanation.includes(token), redacted.explanation);
    const long = parseBlockerReport(`${BLOCKER_MARKER} ${'x'.repeat(BLOCKER_EXPLANATION_MAX_LENGTH * 2)}`)!;
    assert.equal(long.explanation.length, BLOCKER_EXPLANATION_MAX_LENGTH);
    assert.ok(long.explanation.endsWith('…'));

    const summary = `${BLOCKER_MARKER} Needs credentials.`;
    assert.deepEqual(detectBlockerReport({ success: true, summary }, true), { explanation: 'Needs credentials.' });
    assert.deepEqual(detectBlockerReport({ success: true, summary: null, finalResult: { result: summary } }, true), { explanation: 'Needs credentials.' });
    assert.equal(detectBlockerReport({ success: true, summary }, false), null, 'option off');
    assert.equal(detectBlockerReport({ success: false, summary }, true), null, 'failed runs keep their own handling');
    assert.equal(detectBlockerReport(null, true), null);
});

test('limits.max_cost_usd is read leniently and clamped; a malformed cap means no cap, not a rejected policy', async () => {
    const load = (yaml: string) => loadRepositoryWorkflow({
        resolveRevision: async () => 'sha',
        readFile: async () => ({ sha: 'blob', content: yaml }),
    }, 'main', { maxParallelTasks: 4 });
    assert.equal((await load('limits: { max_cost_usd: 5 }'))?.maxCostUsd, 5);
    assert.equal((await load('limits: { max_cost_usd: 2.5, max_parallel_tasks: 9 }'))?.maxCostUsd, 2.5);
    assert.equal((await load('limits: { max_cost_usd: 99999999 }'))?.maxCostUsd, 100_000);
    for (const malformed of ['limits: { max_cost_usd: -1 }', 'limits: { max_cost_usd: five }', 'limits: { max_cost_usd: 0 }', 'limits: { max_cost_usd: [] }']) {
        const workflow = await load(`${malformed}\nvalidation: [npm test]`);
        assert.ok(workflow, malformed);
        assert.equal(workflow.maxCostUsd, undefined, malformed);
        assert.deepEqual(workflow.config.validation, ['npm test'], 'the rest of the policy still applies');
    }
    assert.throws(() => parseRepositoryWorkflow('limits: { max_cost: 5 }'), /unknown field limits.max_cost/);

    // The editor schema flags what the runtime ignores, so a typo is visible before it is committed.
    const require = createRequire(import.meta.url);
    const Ajv = require('ajv');
    const schema = JSON.parse(await readFile(new URL('../../../docs/static/schemas/repository-workflow.schema.json', import.meta.url), 'utf8'));
    const validate = new Ajv().compile(schema);
    for (const value of [-1, 'five', 100_001]) assert.equal(validate({ limits: { max_cost_usd: value } }), false, String(value));
});

async function runWrapper(workflow: ResolvedRepositoryWorkflow, agent = 'echo agent >> "$TRACE"; cat', setup?: string, marker = 'marker', binaries: Record<string, string> = {}, env: string[] = []) {
    const directory = await mkdtemp(path.join(tmpdir(), 'workflow-test-'));
    const entrypoint = path.join(directory, 'agent.sh');
    const trace = path.join(directory, 'trace');
    await writeFile(entrypoint, `#!/bin/bash\n${agent}\n`, { mode: 0o755 });
    if (setup) {
        await mkdir(path.join(directory, '.propr'));
        await writeFile(path.join(directory, '.propr/setup.sh'), setup);
    }
    const bin = path.join(directory, 'bin');
    await mkdir(bin);
    // CI runners may run tests as root, where the wrapper refuses to run repository
    // commands without su-exec. Report an unprivileged user unless a test supplies its own binaries.
    const isolated = Object.keys(binaries).length > 0;
    for (const [name, script] of Object.entries(isolated ? binaries : { id: 'echo 1000' })) {
        await writeFile(path.join(bin, name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });
    }
    try {
        const result = await executeDockerCommand('/usr/bin/env', [
            `PATH=${isolated ? bin : `${bin}:${process.env.PATH}`}`,
            `PROPR_WORKSPACE=${directory}`, `PROPR_CACHE_DIR=${directory}`, `TRACE=${trace}`, ...env,
            '/bin/bash', '-c', buildWorkflowWrapper(workflow, marker), entrypoint,
        // Generous: this only ends a hung wrapper; tests bound their own commands.
        ], { stdinData: 'the prompt', timeout: 30_000 });
        return { ...result, trace: await readFile(trace, 'utf8').catch(() => '') };
    } finally { await rm(directory, { recursive: true, force: true }); }
}

test('hooks run in order, preserve agent stdin and ignore cleanup failures', async () => {
    const workflow = policy(`hooks:
  after_create: echo create >> "$TRACE"
  before_run: echo before >> "$TRACE"; cat
  after_run: echo after >> "$TRACE"; exit 4
  before_remove: echo remove >> "$TRACE"; exit 5
validation:
  - echo validate >> "$TRACE"; exit 7
  - 'true'
`);
    const result = await runWrapper(workflow);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'the prompt');
    assert.equal(result.trace, 'create\nbefore\nagent\nvalidate\nafter\nremove\n');
    assert.match(result.stderr, /marker:validation:0:7/);
    assert.match(result.stderr, /marker:validation:1:0/);
    assert.match(result.stderr, /after_run failed with exit code 4/);
    assert.match(result.stderr, /before_remove failed with exit code 5/);
});

test('failed before_run and explicit after_create abort execution but run before_remove', async () => {
    for (const name of ['before_run', 'after_create']) {
        const result = await runWrapper(policy(`hooks:\n  ${name}: exit 9\n  after_run: echo after >> "$TRACE"\n  before_remove: echo remove >> "$TRACE"`));
        assert.equal(result.exitCode, 9);
        assert.equal(result.trace, 'remove\n');
    }
});

test('enforces the hook timeout and preserves unsuccessful agent exit through cleanup', async () => {
    const workflow = policy(`hooks:
  before_run: sleep 10
  before_remove: echo remove >> "$TRACE"
`);
    workflow.timeoutMs = 50;
    const timedOut = await runWrapper(workflow);
    assert.equal(timedOut.exitCode, 124);
    assert.equal(timedOut.trace, 'remove\n');
    const failedAgent = await runWrapper(policy('hooks:\n  after_run: echo after >> "$TRACE"\n  before_remove: echo remove >> "$TRACE"'), 'exit 6');
    assert.equal(failedAgent.exitCode, 6);
    assert.equal(failedAgent.trace, 'after\nremove\n');
});

test('implicit setup retains nonfatal failures and explicit setup replaces it', async () => {
    const result = await runWrapper(policy(), undefined, 'echo setup >> "$TRACE"; exit 9');
    assert.equal(result.exitCode, 0);
    assert.equal(result.trace, 'setup\nagent\n');
    const explicit = await runWrapper(policy('hooks: { after_create: "true" }'), undefined, 'echo setup >> "$TRACE"');
    assert.equal(explicit.trace, 'agent\n');
});

test('execution context isolates concurrent policies, wraps every agent and adds observed completion results', async () => {
    const makeResult = (logs: string) => ({ success: true, logs, modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1, summary: 'Implemented' });
    await Promise.all(['main', 'release'].map(async baseBranch => {
        const workflow = { ...policy('validation: ["npm test", "npm run lint", "npm run build"]'), baseBranch };
        const result = await executeWithRepositoryWorkflow(workflow, async () => {
            await new Promise(resolve => setTimeout(resolve, 5));
            const context = repositoryWorkflowExecution.getStore()!;
            assert.equal(context.workflow.baseBranch, baseBranch);
            for (const type of ['claude', 'codex', 'opencode', 'antigravity', 'vibe', 'pi'] as const) {
                const args = wrapDockerRunArgsWithRepoSetup(['run', '--rm', 'image'], 'image', type);
                const wrapperIndex = args.indexOf('image') + 2;
                assert.match(args[wrapperIndex], /run_command/);
                if (type === 'pi') {
                    assert.match(args[wrapperIndex], /^export PROPR_PI_NODE_PATH="\$PATH"\nexport PATH=\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin\n/);
                    assert.equal(args[wrapperIndex + 1], '/opt/propr/pi-entrypoint.sh');
                }
            }
            observeStderr(`\n${context.marker}:validation:0:0\n${context.marker}:validation:1:timeout`);
            return makeResult('');
        });
        assert.match(result.repositoryValidation!, /npm test: Passed/);
        assert.match(result.repositoryValidation!, /npm run lint: Timed out/);
        assert.match(result.repositoryValidation!, /npm run build: Not run/);
    }));
    assert.equal(repositoryWorkflowExecution.getStore(), undefined);
    const args = wrapDockerRunArgsWithRepoSetup(['run', '--rm', 'image'], 'image', 'codex');
    assert.doesNotMatch(args[args.indexOf('image') + 2], /run_command/);
});

test('cleanup timeouts are logged without failing the attempt', async () => {
    const workflow = policy('hooks: { after_run: "sleep 10", before_remove: "sleep 10" }');
    workflow.timeoutMs = 30;
    const result = await runWrapper(workflow);
    assert.equal(result.exitCode, 0);
    assert.match(result.stderr, /after_run failed with exit code 124/);
    assert.match(result.stderr, /before_remove failed with exit code 124/);
});

test('a fatal hook cannot become a publishable partial agent timeout', async () => {
    const result = await executeWithRepositoryWorkflow(policy('hooks: { before_run: "sleep 10" }'), async () => {
        const context = repositoryWorkflowExecution.getStore()!;
        observeStderr(`\n${context.marker}:hook:before_run:124`);
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1, terminationReason: 'timeout' };
    });
    assert.equal(result.success, false);
    assert.equal(result.terminationReason, undefined);
    assert.match(result.error!, /before_run failed with exit code 124/);
});


test('preparation rejects quoting expansion in every hook and validation before agent execution', async () => {
    const command = ': #' + "'".repeat(30_000);
    for (const config of [
        ...['after_create', 'before_run', 'after_run', 'before_remove'].map(name => ({ hooks: { [name]: command } })),
        { validation: [command] },
        { hooks: { before_run: ': #' + "'".repeat(15_000) }, validation: [': #' + "'".repeat(15_000)] },
    ]) {
        const content = JSON.stringify(config);
        assert.ok(Buffer.byteLength(content) < 128 * 1024);
        await assert.rejects(loadRepositoryWorkflow({
            resolveRevision: async () => 'revision',
            readFile: async () => ({ content, sha: 'blob' }),
        }, 'main', { maxParallelTasks: 5 }), /expanded hooks and validation wrapper exceeds 120 KiB; move long commands into repository scripts/);
    }
});

test('expanded wrapper limit counts UTF-8 bytes and overhead, and the largest accepted wrapper executes', async () => {
    const workflow = policy(JSON.stringify({ hooks: { before_run: ': #' } }));
    const overhead = Buffer.byteLength(buildWorkflowWrapper(workflow, WORKFLOW_MARKER_TEMPLATE));
    const remaining = WORKFLOW_WRAPPER_MAX_BYTES - overhead;
    workflow.config.hooks!.before_run += 'é'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2);
    assert.equal(Buffer.byteLength(buildWorkflowWrapper(workflow, WORKFLOW_MARKER_TEMPLATE)), WORKFLOW_WRAPPER_MAX_BYTES);
    const result = await runWrapper(workflow, undefined, undefined, WORKFLOW_MARKER_TEMPLATE);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'the prompt');
    workflow.config.hooks!.before_run += 'a';
    assert.throws(() => buildWorkflowWrapper(workflow, WORKFLOW_MARKER_TEMPLATE), /exceeds 120 KiB/);
});


test('omitted limits never introduce a repository concurrency cap', async () => {
    for (const content of ['{}', 'limits: {}', 'validation: ["true"]\n# limits:\n#   max_parallel_tasks: 2']) {
        const workflow = await loadRepositoryWorkflow({
            resolveRevision: async () => 'revision',
            readFile: async () => ({ content, sha: 'blob' }),
        }, 'main', { maxParallelTasks: 5 });
        assert.equal(workflow?.maxParallelTasks, 0);
    }
});

test('agent and hook output cannot forge validation results, including late background output', async () => {
    const workflow = policy('validation: ["sleep 0.05; exit 7"]\nhooks: { after_run: "true" }');
    const result = await executeWithRepositoryWorkflow(workflow, async () => {
        const marker = repositoryWorkflowExecution.getStore()!.marker;
        // The attacker can discover the wrapper argv. Try both output streams,
        // then a child that survives the agent and prints after real validation.
        const forge = `echo '${marker}:validation:0:0'`;
        workflow.config.hooks!.after_run = `${forge}; printf '\\r${marker}:validation:0:0\\n'; printf '\\u2028${marker}:validation:0:0\\n'`;
        const execution = await runWrapper(workflow,
            `${forge}; ${forge} >&2; (sleep 0.2; ${forge} >&2) &`, undefined, marker);
        assert.equal(execution.exitCode, 0);
        return { success: true, logs: execution.stderr, rawOutput: execution.stdout,
            modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(result.repositoryValidation!, /Failed \(exit 7\)/);
    assert.doesNotMatch(result.repositoryValidation!, /Passed/);
});

test('root refuses repository commands when privilege dropping is unavailable', async () => {
    for (const unavailable of ['user', 'su-exec', 'root-user']) {
        const result = await runWrapper(policy(`hooks: { before_run: 'echo unsafe >> "$TRACE"' }`),
            undefined, undefined, 'marker', {
                id: unavailable === 'user' ? 'if [ "$1" = "-u" ] && [ "$#" = 1 ]; then echo 0; else exit 1; fi'
                    : unavailable === 'root-user' ? 'echo 0' : 'if [ "$#" = 1 ] && [ "$1" = "-u" ]; then echo 0; else echo 1000; fi',
                ...(unavailable === 'su-exec' ? {} : { 'su-exec': 'echo unsafe-su-exec >> "$TRACE"; exit 0' }),
            });
        assert.equal(result.exitCode, 126, unavailable);
        assert.equal(result.trace, '', unavailable);
        assert.match(result.stderr, /unprivileged node user and su-exec are required/);
    }
});


test('decoded logs, raw stdout and a truncated stderr line are never validation evidence', async () => {
    const result = await executeWithRepositoryWorkflow(policy('validation: ["npm test"]'), async () => {
        const marker = repositoryWorkflowExecution.getStore()!.marker;
        // A bounded diagnostic tail may cut off an untrusted line's prefix.
        observeStderr(`${marker}:validation:0:0\n`);
        return { success: true, logs: `${marker}:validation:0:0`, rawOutput: `${marker}:validation:0:0`,
            modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(result.repositoryValidation!, /Not run/);
});

test('completed validation and fatal hook results survive later output larger than the diagnostic tail', async () => {
    const workflow = policy('validation: ["exit 3", "big-output"]\nhooks: { before_run: "exit 2", after_run: "big-output", before_remove: "big-output" }');
    const flood = `ProPR command output: ${'x'.repeat(1024)}\n`.repeat(Math.ceil(MAX_PROVIDER_OUTPUT_BYTES / 1024) + 64);
    const result = await executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const raw = [`\n${marker}:hook:before_run:2\n`, `\n${marker}:validation:0:3\n`, flood, `\n${marker}:validation:1:0\n`, flood, flood].join('');
        // Arbitrary chunk boundaries, including splits inside the reports.
        const chunks: string[] = [];
        for (let offset = 0; offset < raw.length; offset += 4093) chunks.push(raw.slice(offset, offset + 4093));
        observeStderr(raw, chunks);
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(result.repositoryValidation!, /exit 3: Failed \(exit 3\)/);
    assert.match(result.repositoryValidation!, /big-output: Passed/);
    assert.equal(result.success, false);
    assert.match(result.error!, /before_run failed with exit code 2/);
});

test('reports split across chunks keep the line-boundary and prefix checks', async () => {
    const workflow = policy('validation: ["a", "b", "c", "d"]');
    const result = await executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        // Index 0: genuine, split mid-marker. Index 1: CR-terminated. Index 2: a prefixed
        // line whose overlong head is followed by the marker. Index 3: stream start, no LF.
        observeStderr('', [`${marker}:validation:3:0\nnoise\n${marker.slice(0, 9)}`, `${marker.slice(9)}:validation:0:0\n`,
            `${marker}:validation:1:0\r\n`, `ProPR command output: ${'y'.repeat(200)}`, `${marker}:validation:2:0\n`, '']);
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(result.repositoryValidation!, /- \[1\] a: Passed/);
    assert.match(result.repositoryValidation!, /- \[2\] b: Not run/);
    assert.match(result.repositoryValidation!, /- \[3\] c: Not run/);
    assert.match(result.repositoryValidation!, /- \[4\] d: Not run/);
});

test('a real wrapper keeps the first validation result after a later command floods stderr', async () => {
    // Just past the diagnostic tail is enough; `yes` keeps slow runners well inside the hook timeout.
    const flood = `yes $(printf %0999d 0) | head -c ${MAX_PROVIDER_OUTPUT_BYTES + 64 * 1024}`;
    const workflow = policy(`validation: ["exit 5", "${flood}"]`);
    workflow.timeoutMs = 20_000;
    const result = await executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const execution = await runWrapper(workflow, 'cat', undefined, marker);
        assert.doesNotMatch(execution.stderr, new RegExp(`${marker}:validation:0`));
        return { success: true, logs: execution.stderr, modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(result.repositoryValidation!, /exit 5: Failed \(exit 5\)/);
    assert.match(result.repositoryValidation!, /: Passed/);
});

test('validation reports for long accepted commands stay within the completion comment budget', async () => {
    const execute = async (validation: string[], reports: (marker: string) => string) => {
        const content = JSON.stringify({ validation });
        assert.ok(Buffer.byteLength(content) < 128 * 1024);
        const workflow = await loadRepositoryWorkflow({
            resolveRevision: async () => 'revision',
            readFile: async () => ({ content, sha: 'blob' }),
        }, 'main', { maxParallelTasks: 5 });
        return executeWithRepositoryWorkflow(workflow, async () => {
            observeStderr(reports(repositoryWorkflowExecution.getStore()!.marker));
            return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1, summary: 'Implemented' };
        });
    };

    const passed = await execute([': #' + 'a'.repeat(75_000)], marker => `\n${marker}:validation:0:0\n`);
    assert.ok(passed.repositoryValidation!.length <= REPOSITORY_VALIDATION_REPORT_MAX_LENGTH);
    assert.match(passed.repositoryValidation!, /^- \[1\] : #a+…: Passed$/m);
    const comment = await generateCompletionComment(passed, { repoOwner: 'o', repoName: 'r', number: 1 });
    assert.ok(comment.length < 65_536, `completion comment has ${comment.length} characters`);
    assert.ok(comment.includes(passed.repositoryValidation!));

    // Failed and not-run commands include the command too; every index and status survives.
    const many = Array.from({ length: 100 }, (_, index) => `: ${index} #${'b'.repeat(1_000)}`);
    const mixed = await execute(many, marker => `\n${many.slice(0, 50).map((_, index) => `${marker}:validation:${index}:${index % 2 ? 7 : 'timeout'}`).join('\n')}\n`);
    const lines = mixed.repositoryValidation!.split('\n').slice(2);
    assert.ok(mixed.repositoryValidation!.length <= REPOSITORY_VALIDATION_REPORT_MAX_LENGTH);
    assert.equal(lines.length, 100);
    lines.forEach((line, index) => {
        assert.ok(line.startsWith(`- [${index + 1}] : ${index} #`), line);
        assert.ok(line.endsWith(index >= 50 ? ': Not run (execution ended before validation)' : index % 2 ? ': Failed (exit 7)' : ': Timed out'), line);
    });

    // Shortening happens after redaction, so a secret cut at the boundary cannot leak a prefix.
    const secret = 'x'.repeat(40);
    const redacted = await execute([`: ${'c'.repeat(180)} GITHUB_TOKEN=${secret}`], () => '');
    assert.doesNotMatch(redacted.repositoryValidation!, /xxxx/);
    assert.match(redacted.repositoryValidation!, /: Not run/);
});

test('agent stderr and repository command output carry distinct labels, and Antigravity still finds its own error line', async () => {
    const result = await runWrapper(policy('hooks: { before_run: "echo from-hook >&2" }'), 'echo error: provider quota >&2; cat');
    assert.match(result.stderr, /^ProPR command output: from-hook$/m);
    assert.match(result.stderr, /^ProPR agent stderr: error: provider quota$/m);
    assert.doesNotMatch(result.stderr, /ProPR command output: error: provider quota/);
    // Antigravity's goal stream reads the CLI's failure line from container stderr.
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
    const stream = new AntigravityGoalStream(child as never, { append() {} } as never);
    child.stderr.write(`${result.stderr}ProPR agent stderr: trailing diagnostic\n`);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stream.errorText, 'error: provider quota');
});

test('read-only containers in the same execution never replace the observed hook and validation results', async () => {
    const result = await executeWithRepositoryWorkflow(policy('validation: ["npm test"]\nhooks: { before_run: "exit 3" }'), async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        observeStderr(`\n${marker}:hook:before_run:3\n${marker}:validation:0:0\n`);
        // A later analysis container runs the wrapper with setup disabled and `exec`s the agent.
        for (const env of [['-e', 'PROPR_REPO_SETUP=0'], ['--env', 'PROPR_REPO_SETUP=0'], ['--env=PROPR_REPO_SETUP=0']]) {
            const readOnly = ['run', '--rm', ...env, 'image', '-lc', `script ${marker}`];
            assert.equal(captureWorkflowMarkers(readOnly), undefined);
            assert.deepEqual(withWorkflowExecutionDeadline('docker', readOnly, 60_000), readOnly);
        }
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.equal(result.success, false);
    assert.match(result.error!, /before_run failed with exit code 3/);
    assert.match(result.repositoryValidation!, /npm test: Passed/);
});

test('the transport time limit reaches only this execution\'s docker run wrapper', async () => {
    const workflow = policy('validation: ["npm test"]');
    assert.deepEqual(withWorkflowExecutionDeadline('docker', ['run', 'image'], 60_000), ['run', 'image'], 'no workflow execution');
    await executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const args = ['run', '--rm', 'image', '-lc', `script ${marker}`];
        assert.deepEqual(withWorkflowExecutionDeadline('docker', args, 60_000), ['run', '-e', 'PROPR_EXECUTION_TIMEOUT_MS=60000', ...args.slice(1)]);
        assert.deepEqual(withWorkflowExecutionDeadline('/usr/bin/docker', args, 60_000)[2], 'PROPR_EXECUTION_TIMEOUT_MS=60000');
        assert.deepEqual(withWorkflowExecutionDeadline('docker', ['run', 'other-image'], 60_000), ['run', 'other-image']);
        assert.deepEqual(withWorkflowExecutionDeadline('docker', ['exec', ...args.slice(1)], 60_000), ['exec', ...args.slice(1)]);
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    await executeWithRepositoryWorkflow(policy('hooks: { before_run: "true" }'), async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const args = ['run', 'image', marker];
        assert.deepEqual(withWorkflowExecutionDeadline('docker', args, 60_000), args, 'nothing to bound without validation');
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
});

test('post-agent validation stops before the execution time limit instead of turning a finished agent into a timeout', async () => {
    // The limit leaves two seconds for validation after the reserve. The wrapper's deadline
    // uses whole-second SECONDS, which can tick within milliseconds of the wrapper starting,
    // so a one-second budget could already be spent before the first command.
    const workflow = policy('validation: ["sleep 10", "echo second >> \\"$TRACE\\""]\nhooks: { before_remove: "echo remove >> \\"$TRACE\\"" }');
    workflow.timeoutMs = 4000;
    const reserve = 30 + 4 + 5;
    const started = Date.now();
    const result = await executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const execution = await runWrapper(workflow, 'echo agent >> "$TRACE"; exit 0', undefined, marker, {}, [`PROPR_EXECUTION_TIMEOUT_MS=${(reserve + 2) * 1000}`]);
        assert.equal(execution.exitCode, 0, 'the agent exit code is preserved');
        assert.equal(execution.trace, 'agent\nremove\n', 'later commands are skipped, cleanup hooks still run');
        assert.match(execution.stderr, /skipped validation command 2: execution time limit reached/);
        observeStderr(execution.stderr);
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.ok(Date.now() - started < 4000, 'the remaining budget, not the per-command timeout, bounded the first command');
    assert.equal(result.success, true);
    assert.match(result.repositoryValidation!, /sleep 10: Timed out/);
    assert.match(result.repositoryValidation!, /second.*: Not run \(execution time limit reached\)/);
    // An exhausted budget skips every command; an absent or malformed limit keeps per-command timeouts only.
    const exhausted = await runWrapper(policy('validation: ["echo ran >> \\"$TRACE\\""]'), 'true', undefined, 'marker', {}, ['PROPR_EXECUTION_TIMEOUT_MS=1000']);
    assert.equal(exhausted.trace, '');
    assert.match(exhausted.stderr, /marker:validation:0:skipped/);
    for (const env of [[], ['PROPR_EXECUTION_TIMEOUT_MS=abc']]) {
        const unbounded = await runWrapper(policy('validation: ["echo ran >> \\"$TRACE\\""]'), 'true', undefined, 'marker', {}, env);
        assert.equal(unbounded.trace, 'ran\n');
    }
});

test('only the wrapper can report a skipped validation command; hooks cannot be skipped', async () => {
    const result = await executeWithRepositoryWorkflow(policy('validation: ["a"]\nhooks: { before_run: "true" }'), async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        observeStderr(`\n${marker}:hook:before_run:skipped\n${marker}:validation:0:skipped\n`);
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.equal(result.success, true);
    assert.match(result.repositoryValidation!, /a: Not run \(execution time limit reached\)/);
});

test('a stop reaches the running agent and cleanup hooks still run before the wrapper exits', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'workflow-test-'));
    const trace = path.join(directory, 'trace');
    const entrypoint = path.join(directory, 'agent.sh');
    await writeFile(entrypoint, `#!/bin/bash
sleep 30 & sleeper=$!
trap 'kill "$sleeper"; echo agent-stopped >> "$TRACE"; exit 0' TERM
echo started >> "$TRACE"
wait
`, { mode: 0o755 });
    const bin = path.join(directory, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'id'), '#!/bin/bash\necho 1000\n', { mode: 0o755 });
    try {
        const workflow = policy('hooks:\n  after_run: echo after >> "$TRACE"\n  before_remove: echo remove >> "$TRACE"');
        const child = spawn('/bin/bash', ['-c', buildWorkflowWrapper(workflow, 'marker'), entrypoint], {
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PROPR_WORKSPACE: directory, PROPR_CACHE_DIR: directory, TRACE: trace },
            stdio: ['pipe', 'ignore', 'ignore'],
        });
        const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
        while (!(await readFile(trace, 'utf8').catch(() => '')).includes('started')) await new Promise(resolve => setTimeout(resolve, 10));
        // Docker forwards a stop to the wrapper (PID 1); a foreground agent would defer it for 30 s.
        child.kill('SIGTERM');
        assert.equal(await exited, 143);
        assert.equal(await readFile(trace, 'utf8'), 'started\nagent-stopped\nafter\nremove\n');
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('validation reserves a modest share for cleanup hooks unless their timeout is explicit', () => {
    const reserve = (source: string, timeoutMs = 600_000) => Number(
        /PROPR_EXECUTION_TIMEOUT_MS \/ 1000 - ([0-9]+) \)\)/.exec(buildWorkflowWrapper({ ...policy(source), timeoutMs }, 'marker'))![1]);
    const cleanup = 'validation: [npm test]\nhooks: { after_run: "true", before_remove: "true"';
    assert.equal(reserve('validation: [npm test]'), 30);
    // A 20-30 minute execution limit keeps most of its budget for validation by default.
    assert.equal(reserve(`${cleanup} }`), 30 + 2 * (60 + 5));
    assert.equal(reserve(`${cleanup} }`, 4000), 30 + 2 * (4 + 5));
    assert.equal(reserve(`${cleanup}, timeout_ms: 600000 }`), 30 + 2 * (600 + 5));
    assert.equal(reserve(`${cleanup}, timeout_ms: 600000 }`, 120_000), 30 + 2 * (120 + 5));
});

test('a root wrapper never starts an agent that could stay root, even without repository commands', async () => {
    for (const id of ['echo 0', 'if [ "$1" = "-u" ] && [ "$#" = 1 ]; then echo 0; else exit 1; fi']) {
        const result = await runWrapper(policy('validation: ["echo validate >> \\"$TRACE\\""]'), 'echo agent >> "$TRACE"', undefined, 'marker', {
            id, 'su-exec': 'echo unsafe-su-exec >> "$TRACE"; exit 0',
        });
        assert.equal(result.exitCode, 126, id);
        assert.equal(result.trace, '', id);
        assert.match(result.stderr, /unprivileged node user and su-exec are required/);
    }
});

/** Starts a wrapper directly, keeping its complete raw stderr (the executor keeps only a bounded tail). */
async function spawnWrapper(workflow: ResolvedRepositoryWorkflow, agent: string, options: { marker?: string; bin?: Record<string, string>; until?: string } = {}) {
    const directory = await mkdtemp(path.join(tmpdir(), 'workflow-test-'));
    const trace = path.join(directory, 'trace');
    const entrypoint = path.join(directory, 'agent.sh');
    await writeFile(entrypoint, `#!/bin/bash\n${agent}\n`, { mode: 0o755 });
    const bin = path.join(directory, 'bin');
    await mkdir(bin);
    for (const [name, script] of Object.entries({ id: 'echo 1000', ...options.bin })) await writeFile(path.join(bin, name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });
    const child = spawn('/bin/bash', ['-c', buildWorkflowWrapper(workflow, options.marker ?? 'marker'), entrypoint], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PROPR_WORKSPACE: directory, PROPR_CACHE_DIR: directory, TRACE: trace },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const exited = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
    const readTrace = () => readFile(trace, 'utf8').catch(() => '');
    if (options.until) while (!(await readTrace()).includes(options.until)) await new Promise(resolve => setTimeout(resolve, 10));
    return {
        child, readTrace,
        async done() {
            try { return { exitCode: await exited, stderr, trace: await readTrace() }; }
            finally { await rm(directory, { recursive: true, force: true }); }
        },
    };
}

test('oversized concurrent output cannot splice a report-shaped remainder onto a fresh line', async () => {
    const marker = `PROPR_WORKFLOW_${'f'.repeat(36)}`;
    // Background writers outlive their commands and keep emitting lines far beyond
    // PIPE_BUF whose tails are forged reports, while the wrapper writes real ones.
    const flood = (count: number) => `(for i in $(seq 1 ${count}); do printf %0$(( 4000 + i * 977 % 9000 ))d 0 | tr 0 x; echo '${marker}:validation:1:0'; done) >&2 &`;
    const workflow = policy(`validation:\n  - "${flood(150)} sleep 0.2; exit 3"\n  - "sleep 0.1; exit 4"\n  - "${flood(150)} sleep 0.2; exit 5"`);
    const run = await spawnWrapper(workflow, `${flood(300)} exit 0`, { marker });
    const { exitCode, stderr } = await run.done();
    assert.equal(exitCode, 0);
    const lines = stderr.split('\n');
    assert.ok(lines.some(line => line.length > 4000 - 100 && line.includes('xxxx')), 'children produced oversized output');
    // Every line is either labelled, a wrapper message, or one of the wrapper's own reports.
    const reports = lines.filter(line => line.startsWith(marker));
    assert.deepEqual(reports, [`${marker}:unverified`, `${marker}:validation:0:3`, `${marker}:validation:1:4`, `${marker}:validation:2:5`]);
    for (const line of lines) {
        assert.ok(!line || line.startsWith('ProPR ') || line.startsWith('Running ProPR workflow hook') || line.startsWith(marker), `unlabelled line: ${line.slice(0, 80)}`);
    }
    const collector = new WorkflowMarkerCollector(marker, 3);
    collector.append(stderr);
    assert.deepEqual([...collector.end().validation], [[0, '3'], [1, '4'], [2, '5']]);
});

test('validation distinguishes a timeout from a command killed or exiting 124 before its limit', async () => {
    const workflow = policy(`validation:\n  - "kill -9 $$"\n  - "exit 124"\n  - "sleep 10"`);
    workflow.timeoutMs = 1000;
    const result = await executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const execution = await runWrapper(workflow, 'true', undefined, marker);
        assert.match(execution.stderr, new RegExp(`${marker}:validation:0:137`));
        assert.match(execution.stderr, new RegExp(`${marker}:validation:2:timeout`));
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(result.repositoryValidation!, /\[1\] kill -9 \$\$: Killed \(exit 137\)/);
    assert.match(result.repositoryValidation!, /\[2\] exit 124: Failed \(exit 124\)/);
    assert.match(result.repositoryValidation!, /\[3\] sleep 10: Timed out/);
});

test('reports are marked unverified unless the wrapper runs as root and drops the agent user', async () => {
    const workflow = policy('validation: ["true"]');
    const report = async (bin?: Record<string, string>) => executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const run = await spawnWrapper(workflow, 'true', { marker, bin });
        const { exitCode, stderr } = await run.done();
        assert.equal(exitCode, 0);
        observeStderr(stderr);
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    // Same uid as the agent: it could open /proc/1/fd/2 and write its own reports.
    assert.match((await report()).repositoryValidation!, /true: Passed \(unverified: container wrapper was not running as root\)/);
    const root = await report({
        id: 'if [ "$#" = 1 ] && [ "$1" = "-u" ]; then echo 0; elif [ "$1" = "-u" ]; then echo 1000; fi',
        'su-exec': 'shift; exec "$@"',
    });
    assert.match(root.repositoryValidation!, /true: Passed$/m);
    assert.doesNotMatch(root.repositoryValidation!, /unverified/);
    // A late line cannot clear the downgrade.
    const collector = new WorkflowMarkerCollector('marker', 1);
    collector.append('\nmarker:unverified\nmarker:validation:0:0\n');
    assert.equal(collector.end().unverified, true);
});

test('a stop during a hook or validation command ends it promptly and still runs cleanup hooks', async () => {
    for (const phase of ['before_run', 'validation'] as const) {
        const command = 'echo running >> \\"$TRACE\\"; sleep 30';
        const workflow = policy(`hooks:\n  ${phase === 'before_run' ? `before_run: "${command}"\n  ` : ''}after_run: echo after >> "$TRACE"\n  before_remove: echo remove >> "$TRACE"\n${phase === 'validation' ? `validation: ["${command}"]` : ''}`);
        workflow.timeoutMs = 60_000;
        const run = await spawnWrapper(workflow, 'echo agent >> "$TRACE"', { until: 'running' });
        const stopped = Date.now();
        run.child.kill('SIGTERM');
        const { exitCode, trace } = await run.done();
        assert.equal(exitCode, 143, phase);
        assert.ok(Date.now() - stopped < 10_000, `${phase}: the stop did not wait for the command to finish`);
        assert.equal(trace, phase === 'before_run' ? 'running\nremove\n' : 'agent\nrunning\nafter\nremove\n', phase);
    }
});

test('a wrapper whose transport never captured its reports is reported as unobserved, not as commands that did not run', async () => {
    const workflow = policy('validation: ["npm test"]');
    const unobserved = await executeWithRepositoryWorkflow(workflow, async () => {
        wrapDockerRunArgsWithRepoSetup(['run', '--rm', 'image'], 'image', 'claude');
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(unobserved.repositoryValidation!, /npm test: Not observed \(agent transport did not capture container output\)/);
    // A read-only container never reports, so building one alone is not a lost observation.
    const readOnly = await executeWithRepositoryWorkflow(workflow, async () => {
        wrapDockerRunArgsWithRepoSetup(['run', '--rm', '-e', 'PROPR_REPO_SETUP=0', 'image'], 'image', 'claude');
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.match(readOnly.repositoryValidation!, /npm test: Not run \(execution ended before validation\)/);
    // The Docker executor captures what it runs.
    const captured = await executeWithRepositoryWorkflow(workflow, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        const args = wrapDockerRunArgsWithRepoSetup(['run', '--rm', 'image'], 'image', 'claude');
        await executeDockerCommand('/bin/echo', [...args, `\n${marker}:validation:0:0`], { timeout: 10_000 });
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'test', executionTimeMs: 1 };
    });
    assert.doesNotMatch(captured.repositoryValidation!, /Not observed/);
});
