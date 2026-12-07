import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

process.env.NODE_ENV ??= 'test';

after(async () => {
    const { closeConnection } = await import('../packages/core/src/db/connection.ts');
    await closeConnection();
});

const {
    readVisualPreviewTools, agentImageVisualPreviewTools, parseSpriteVisualPreviewProbe, recordSpriteVisualPreviewProbe,
    readSpriteVisualPreviewProbe, VISUAL_PREVIEW_TOOLS_SINCE,
} = await import('../packages/core/src/agents/runtime/visualPreviewTools.ts');
const { readAgentRuntimeCapabilityReport } = await import('../packages/core/src/agents/runtime/agentRuntimeCapabilityReport.ts');

const openPolicy = async () => ({ mode: 'open' as const, enforced: false, allow: [], ignoreRepositoryAllow: false });

function dataDir(t: { after: (fn: () => void) => void }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-preview-tools-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('the published agent image from the first release with preview tools reports images and video available', () => {
    for (const image of [`propr/agent:${VISUAL_PREVIEW_TOOLS_SINCE}`, 'docker.io/propr/agent:1.0.0', 'propr/agent:v0.10.2']) {
        const report = agentImageVisualPreviewTools(image, 'PROPR_FLY_IMAGE');
        assert.deepEqual([report.images, report.video, report.source], ['available', 'available', 'agent-image'], image);
    }
});

test('an older published agent image reports previews unavailable with the release to move to', () => {
    const report = agentImageVisualPreviewTools('propr/agent:0.9.4', 'PROPR_FLY_IMAGE');
    assert.deepEqual([report.images, report.video], ['unavailable', 'unavailable']);
    assert.match(report.reason, /predates 0\.9\.5/);
    assert.match(report.reason, /propr\/agent:0\.9\.5 or later/);
});

test('a custom or unversioned agent image reports previews unknown and names what the image needs', () => {
    for (const image of ['registry.fly.io/my-agents:deployment-1', 'ghcr.io/acme/agent:1.0.0', 'propr/agent:latest', 'propr/agent@sha256:' + 'a'.repeat(64)]) {
        const report = agentImageVisualPreviewTools(image, 'PROPR_FLY_IMAGE');
        assert.deepEqual([report.images, report.video], ['unknown', 'unknown'], image);
        assert.match(report.reason, new RegExp(`PROPR_FLY_IMAGE ${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
        assert.match(report.reason, /libnss3.*ffmpeg with libx264/);
    }
});

test('the Fly Machines capability report reflects PROPR_FLY_IMAGE', async () => {
    const available = await readAgentRuntimeCapabilityReport({ loadPolicy: openPolicy,
        environment: { PROPR_AGENT_RUNTIME: 'fly-machines', PROPR_FLY_IMAGE: `propr/agent:${VISUAL_PREVIEW_TOOLS_SINCE}` } });
    assert.equal(available.runtime, 'fly-machines');
    assert.deepEqual([available.visualPreviews.images, available.visualPreviews.video], ['available', 'available']);

    const missing = await readAgentRuntimeCapabilityReport({ loadPolicy: openPolicy,
        environment: { PROPR_AGENT_RUNTIME: 'fly-machines', PROPR_FLY_IMAGE: 'propr/agent:0.9.4' } });
    assert.deepEqual([missing.visualPreviews.images, missing.visualPreviews.video], ['unavailable', 'unavailable']);

    const unset = readVisualPreviewTools('fly-machines', {});
    assert.deepEqual([unset.images, unset.reason], ['unknown', 'PROPR_FLY_IMAGE is not set.']);
});

test('the Docker capability report points at propr doctor for the per-agent image check', async () => {
    const report = await readAgentRuntimeCapabilityReport({ environment: {}, loadPolicy: openPolicy });
    assert.equal(report.runtime, 'docker');
    assert.deepEqual([report.visualPreviews.images, report.visualPreviews.video], ['unknown', 'unknown']);
    assert.match(report.visualPreviews.reason, /propr doctor/);
});

test('Sprite setup probe lines parse; anything else is ignored', () => {
    const now = new Date('2026-12-07T12:00:00Z');
    assert.deepEqual(parseSpriteVisualPreviewProbe('ProPR Sprite setup: installing\nProPR Sprite setup: visual preview tools: chromium=available ffmpeg=unavailable\n', now),
        { chromium: 'available', ffmpeg: 'unavailable', checkedAt: '2026-12-07T12:00:00.000Z' });
    assert.equal(parseSpriteVisualPreviewProbe('ProPR Sprite setup: visual preview tools: chromium=maybe ffmpeg=available'), undefined);
    assert.equal(parseSpriteVisualPreviewProbe(''), undefined);
});

test('the Sprites capability report shows the latest setup probe: none yet, available and missing', async t => {
    const environment = { PROPR_AGENT_RUNTIME: 'sprites', DATA_DIR: dataDir(t) };
    const none = await readAgentRuntimeCapabilityReport({ environment, loadPolicy: openPolicy });
    assert.deepEqual([none.visualPreviews.images, none.visualPreviews.video, none.visualPreviews.source], ['unknown', 'unknown', 'sprite-setup']);
    assert.match(none.visualPreviews.reason, /No Sprite has reported/);

    recordSpriteVisualPreviewProbe({ chromium: 'available', ffmpeg: 'available', checkedAt: '2026-12-07T12:00:00.000Z' }, environment);
    const ready = await readAgentRuntimeCapabilityReport({ environment, loadPolicy: openPolicy });
    assert.deepEqual([ready.visualPreviews.images, ready.visualPreviews.video], ['available', 'available']);

    recordSpriteVisualPreviewProbe({ chromium: 'available', ffmpeg: 'unavailable', checkedAt: '2026-12-07T12:05:00.000Z' }, environment);
    const noVideo = await readAgentRuntimeCapabilityReport({ environment, loadPolicy: openPolicy });
    assert.deepEqual([noVideo.visualPreviews.images, noVideo.visualPreviews.video], ['available', 'unavailable']);
    assert.match(noVideo.visualPreviews.reason, /missing ffmpeg with libx264/);

    recordSpriteVisualPreviewProbe({ chromium: 'unavailable', ffmpeg: 'available', checkedAt: '2026-12-07T12:10:00.000Z' }, environment);
    const noChromium = await readAgentRuntimeCapabilityReport({ environment, loadPolicy: openPolicy });
    assert.deepEqual([noChromium.visualPreviews.images, noChromium.visualPreviews.video], ['unavailable', 'unavailable'], 'recordings need Chromium too');
    assert.match(noChromium.visualPreviews.reason, /headless Chromium cannot start/);
    assert.match(noChromium.visualPreviews.reason, /worker log/);
});

test('an unreadable or malformed Sprite probe file reads as no probe', t => {
    const environment = { DATA_DIR: dataDir(t) };
    fs.writeFileSync(path.join(environment.DATA_DIR, 'sprites-visual-preview-tools.json'), '{"chromium":"yes"}');
    assert.equal(readSpriteVisualPreviewProbe(environment), undefined);
    fs.writeFileSync(path.join(environment.DATA_DIR, 'sprites-visual-preview-tools.json'), 'not json');
    assert.equal(readSpriteVisualPreviewProbe(environment), undefined);
});
