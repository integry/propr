import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_WORKSPACE_PATH, rewriteWorkspaceLinks } from '@propr/shared';
import { AGENT_WORKSPACE_PATH as runtimeWorkspacePath } from '../packages/core/src/agents/runtime/agentRunSpec.js';

const headSha = 'f'.repeat(40);
const context = { repoOwner: 'octocat', repoName: 'project', headSha };
const blob = `https://github.com/octocat/project/blob/${headSha}`;

test('links files at the immutable PR head, with optional line anchors', () => {
    const source = `Updated [**README**](${AGENT_WORKSPACE_PATH}/README.md:4), [tests](${AGENT_WORKSPACE_PATH}/test/example.ts:12-18 "Updated tests") and [LICENSE](${AGENT_WORKSPACE_PATH}/LICENSE).`;
    assert.equal(rewriteWorkspaceLinks(source, context),
        `Updated [**README**](${blob}/README.md#L4), [tests](${blob}/test/example.ts#L12-L18 "Updated tests") and [LICENSE](${blob}/LICENSE).`);
});

test('preserves URL fragments and encoded hashes in workspace citations', () => {
    const source = [
        '[Lines](/home/node/workspace/src/main.ts#L7-L9)',
        '[Filename](/home/node/workspace/src/main.ts%23L7-L9)',
        '[Both](file:///home/node/workspace/src/example%23draft.ts#L7)',
        '[Notes](/home/node/workspace/docs/Release Notes.md#L7)',
        '[Details](</home/node/workspace/docs/notes.md#release (v2>)',
    ].join('\n');
    assert.equal(rewriteWorkspaceLinks(source, context), [
        `[Lines](${blob}/src/main.ts#L7-L9)`,
        `[Filename](${blob}/src/main.ts%23L7-L9)`,
        `[Both](${blob}/src/example%23draft.ts#L7)`,
        `[Notes](${blob}/docs/Release%20Notes.md#L7)`,
        `[Details](${blob}/docs/notes.md#release%20%28v2)`,
    ].join('\n'));
});

test('accepts raw and encoded paths and encodes each GitHub path segment once', () => {
    const source = [
        '[Setup](</home/node/workspace/docs/Getting Started (v2).md:11>)',
        '[FAQ](/home/node/workspace/docs/FAQ%20%26%20caf%C3%A9%23%25.md:2-5)',
        '[Notes](/home/node/workspace/docs/Release Notes (v2).md)',
        '[Sample](/home/node/workspace/sample%3A1.txt)',
        '[Encoded](%2Fhome%2Fnode%2Fworkspace%2Fencoded.md:5)',
        '[Config](file:///home/node/workspace/config.yml:3)',
    ].join('\n');
    assert.equal(rewriteWorkspaceLinks(source, context), [
        `[Setup](${blob}/docs/Getting%20Started%20%28v2%29.md#L11)`,
        `[FAQ](${blob}/docs/FAQ%20%26%20caf%C3%A9%23%25.md#L2-L5)`,
        `[Notes](${blob}/docs/Release%20Notes%20%28v2%29.md)`,
        `[Sample](${blob}/sample%3A1.txt)`,
        `[Encoded](${blob}/encoded.md#L5)`,
        `[Config](${blob}/config.yml#L3)`,
    ].join('\n'));
});

test('uses the workspace mount shared by Docker, Sprites and Fly and accepts a run-specific workspace path', () => {
    assert.equal(runtimeWorkspacePath, '/home/node/workspace');
    const workspacePath = '/tmp/git-processor/worktrees/octocat/project/issue-12';
    const summary = `[Runtime](${runtimeWorkspacePath}/README.md:4) and [Worktree](${workspacePath}/docs/file.md).`;
    assert.equal(rewriteWorkspaceLinks(summary, { ...context, workspacePath: workspacePath + '/' }),
        `[Runtime](${blob}/README.md#L4) and [Worktree](${blob}/docs/file.md).`);
});

test('turns outside-workspace links and unpublishable file references into code text', () => {
    const source = 'See [logs](/tmp/log:5), [neighbor](/home/node/workspace-other/file), [`escaped`](/home/node/workspace/%2e%2e/file) and [external](/home/node/workspace/../../etc/system).';
    assert.equal(rewriteWorkspaceLinks(source, context), 'See `logs`, `neighbor`, `escaped` and `external`.');
    assert.equal(rewriteWorkspaceLinks('[file](/home/node/workspace/file:2)'), '`file`');
});

test('leaves web and relative links, images and literal Markdown alone', () => {
    const source = [
        '[Website](https://example.com/a%20b "Title") [CDN](//example.com/docs)',
        '[File](docs/readme.md) [Heading](#heading)',
        '![Preview](/home/node/workspace/preview.png)',
        '\\[Example](/home/node/workspace/a)',
        '`[Example](/home/node/workspace/b)`',
        '',
        '~~~markdown',
        '[Example](/home/node/workspace/c)',
        '~~~',
    ].join('\n');
    assert.equal(rewriteWorkspaceLinks(source, context), source);
});

test('rewrites reference-style citations without changing unrelated definitions', () => {
    const source = '[Setup][instructions] and [Website][docs].\n\n> [instructions]: /home/node/workspace/setup.md#L3\n\n[docs]: https://example.com/docs';
    assert.equal(rewriteWorkspaceLinks(source, context),
        `[Setup](${blob}/setup.md#L3) and [Website][docs].\n\n> [instructions]: /home/node/workspace/setup.md#L3\n\n[docs]: https://example.com/docs`);
});
