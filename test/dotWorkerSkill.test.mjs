import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('Dot worker onboarding points to a discoverable skill and separates worker from operator MCP', async () => {
    const [skill, guide, operator, settings] = await Promise.all([
        read('skills/propr-dot-worker/SKILL.md'), read('docs/docs/features/dot-agent.md'), read('docs/docs/features/mcp.md'),
        read('propr-ui/src/pages/SettingsPage/DotSetupGuide.tsx'),
    ]);
    assert.match(skill, /^---\nname: propr-dot-worker\ndescription: [^\n]+\n---\n/u);
    assert.match(operator, /\(\.\/dot-agent\.md#connect-dot-to-your-propr-instance\)/u);
    assert.match(settings, /dot-agent#connect-a-trusted-worker-once/u);
    assert.match(guide, /<a id="connect-a-trusted-worker-once" \/>\n\n## Connect Dot to your ProPR instance/u);
    assert.match(guide, /\/integry\/propr\/tree\/main\/skills\/propr-dot-worker/u);
    assert.match(guide, /\/api\/mcp\/dot`/u);
    assert.match(guide, /`dot-worker` scope/u);
    assert.match(guide, /`instance\.manage_agents`[\s\S]*?scope ceiling must allow `execute`/u);
    assert.match(guide, /`get_dot_worker_instructions`[\s\S]*?neither grants permission nor starts work/u);
    assert.match(guide, /### Legacy bearer clients[\s\S]*?`\/api\/mcp` connection/u);
});

test('the skill uses worker tools and does not turn status or stop into a claim', async () => {
    const [skill, worker] = await Promise.all([
        read('skills/propr-dot-worker/SKILL.md'), read('packages/api/mcp/dotWorker.ts'),
    ]);
    for (const name of ['claim_dot_work', 'heartbeat_dot_work', 'report_dot_work_progress', 'complete_dot_work']) {
        assert.ok(worker.includes(`registerTool('${name}'`), `worker catalog implements ${name}`);
        assert.ok(skill.includes('`' + name + '`'), `skill documents ${name}`);
    }
    const mode = label => skill.split('\n').find(line => line.startsWith('- **`' + label + '`**:')) ?? '';
    assert.match(mode('start propr loop'), /at most one loop/u);
    assert.match(mode('propr loop status'), /Never use a claim as a status probe/u);
    assert.match(mode('stop propr loop'), /do not claim a replacement/u);
    assert.match(skill, /Leaving a chat open is not a background schedule|leaving a chat open is not a background schedule/u);
});

test('one-off aliases do not change cadence and scheduled reviews require both server safeguards', async () => {
    const [skill, guide, worker] = await Promise.all([
        read('skills/propr-dot-worker/SKILL.md'), read('docs/docs/features/dot-agent.md'),
        read('packages/api/mcp/dotWorker.ts'),
    ]);
    for (const content of [skill, guide, worker]) {
        assert.match(content, /check propr.*check propr tasks/u);
        assert.match(content, /reviewOnlyClaim/u);
        assert.match(content, /reviewClaimWindowMs/u);
        assert.match(content, /reviewsOnly/u);
        assert.match(content, /30-minute|30 minutes/u);
        assert.match(content, /[Cc]onnectivity/u);
    }
    assert.match(skill, /Do not create, renew, postpone or otherwise change a watch/u);
    assert.match(skill, /Never omit the exact configured repository/u);
    assert.match(skill, /Pause or cancel the saved watch for this exact instance and repository/u);
    assert.match(skill, /find any existing watch|Find any existing watch/u);
    assert.match(skill, /must filter for reviews \*\*before leasing\*\*/u);
    assert.match(guide, /even if\s+nothing was assigned/u);
    assert.match(guide, /expires after seven days/u);
});

test('foreground claim examples opt out of unsupported OAuth work using the exact MCP input', async () => {
    const [skill, guide, worker] = await Promise.all([
        read('skills/propr-dot-worker/SKILL.md'), read('docs/docs/features/dot-agent.md'),
        read('packages/api/mcp/dotWorker.ts'),
    ]);
    const expected = { includePlanning: false, includeMergeConflicts: false };
    const tool = worker.split("server.registerTool('claim_dot_work', {")[1]?.split("server.registerTool('heartbeat_dot_work', {")[0] ?? '';
    const instruction = worker.split("server.registerTool('get_dot_worker_instructions', {")[1]?.split("server.registerTool('claim_dot_work', {")[0] ?? '';
    for (const key of Object.keys(expected)) {
        assert.match(tool, new RegExp(key + ': z\\.boolean\\(\\)\\.optional\\(\\)', 'u'), `${key} is a real claim input`);
        assert.match(tool, new RegExp(key + ' \\?\\? \\(oauth \\|\\| undefined\\)', 'u'), `${key} defaults on for OAuth`);
    }
    for (const [source, content] of [['skill', skill], ['guide', guide], ['MCP help', instruction]]) {
        const json = content.match(/\{\s*"includePlanning"[^{}]+\}/u)?.[0];
        assert.ok(json, `${source} gives a pasteable claim example`);
        assert.deepEqual(JSON.parse(json), expected, `${source} opts out of both unsupported kinds`);
    }
    assert.match(guide, /### Stage a safe first run[\s\S]*?harmless, read-only Dot `analyze` assignment/u);
});

test('checkout guidance preserves the exact revision and the worker lease across text pages', async () => {
    const [skill, guide] = await Promise.all([
        read('skills/propr-dot-worker/SKILL.md'), read('docs/docs/features/dot-agent.md'),
    ]);
    for (const [source, content] of [['skill', skill], ['guide', guide]]) {
        const git = content.search(/authorized Git\s+checkout/u);
        const list = content.indexOf('`list_dot_checkout_files`');
        assert.ok(git >= 0 && list > git, `${source} prefers an existing exact Git checkout`);
        assert.match(content, /`repository`,\s*`id`,\s*`lease`,\s*and\s*`baseSha`/u);
        assert.match(content, /`nextCursor`[^.]*empty pages?|`nextCursor`[^.]*`files` is empty/u);
        assert.match(content, /`nextCursor(?:: null)?`[\s\S]*?`(?:nextCursor: )?null`/u);
        assert.match(content, /`read_dot_checkout_file`/u);
        assert.match(content, /`nextOffset`[^.]*`null`/u);
        assert.match(content, /staged\s+`execute` checkout/u);
        assert.match(content, /blocked[^.]*not as\s+(an\s+)?empty/u);
    }
    assert.match(guide, /A regular `analyze` task does not stage a\s+checkout/u);
    assert.match(guide, /\/api\/mcp\/dot\/checkout\/\{id\}/u, 'binary-capable clients retain the archive path');
});
