import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseImageReference } from './fly/imageResolution.js';
import { DEFAULT_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME } from './runtimeSelection.js';

/**
 * Whether agent runs on the default runtime can produce visual previews
 * (#4115): headless Chromium needs its system libraries (libnss3, libgbm1, …)
 * for screenshots, and video previews also need `ffmpeg` to encode H.264 MP4
 * or GIF and to shrink a recording under the publication caps. A run without
 * them still finishes; it just publishes no previews, so the capability
 * report says why in advance instead of previews silently going missing.
 */
export type VisualPreviewToolStatus = 'available' | 'unavailable' | 'unknown';

export interface VisualPreviewToolsReport {
    /** Screenshots: headless Chromium can start. */
    images: VisualPreviewToolStatus;
    /** Recordings: Chromium can start and ffmpeg can encode H.264 MP4. */
    video: VisualPreviewToolStatus;
    /** Where the answer comes from. */
    source: 'agent-image' | 'sprite-setup';
    reason: string;
}

/** The first ProPR release whose published `propr/agent` image ships Chromium's libraries and ffmpeg. */
export const VISUAL_PREVIEW_TOOLS_SINCE = '0.9.5';
/** What a custom agent image needs for previews, for reasons and docs. */
export const VISUAL_PREVIEW_IMAGE_REQUIREMENTS = 'Chromium\'s system libraries (libnss3, libnspr4, libgbm1, libdrm2, libx11-6, libxkbcommon0, libatk-bridge2.0-0, libasound2, libcups2, libpango-1.0-0 and the rest of the list in Dockerfile.agent) and ffmpeg with libx264';

const PUBLISHED_AGENT_REPOSITORY = 'propr/agent';
const DOCKER_HUB = 'registry-1.docker.io';
const SPRITE_PROBE_FILE = 'sprites-visual-preview-tools.json';
/** The line scripts/sprites-agent-setup.sh prints after its probe. */
const SPRITE_PROBE_LINE = /^ProPR Sprite setup: visual preview tools: chromium=(available|unavailable) ffmpeg=(available|unavailable)$/m;

export interface SpriteVisualPreviewProbe {
    chromium: 'available' | 'unavailable';
    ffmpeg: 'available' | 'unavailable';
    /** ISO time of the Sprite setup that reported it. */
    checkedAt: string;
}

/** The probe result in a Sprite setup's stderr; undefined when the setup printed none. */
export function parseSpriteVisualPreviewProbe(stderr: string, now: Date = new Date()): SpriteVisualPreviewProbe | undefined {
    const match = SPRITE_PROBE_LINE.exec(stderr);
    if (!match) return undefined;
    return { chromium: match[1] as SpriteVisualPreviewProbe['chromium'], ffmpeg: match[2] as SpriteVisualPreviewProbe['ffmpeg'], checkedAt: now.toISOString() };
}

function probeFile(environment: NodeJS.ProcessEnv): string {
    return path.join(environment.DATA_DIR || path.join(process.cwd(), 'data'), SPRITE_PROBE_FILE);
}

/**
 * Saves the latest Sprite setup probe in DATA_DIR, which the worker and the
 * API share, so the API's capability report can show it. Best effort: a
 * failure to save never fails provisioning.
 */
export function recordSpriteVisualPreviewProbe(probe: SpriteVisualPreviewProbe, environment: NodeJS.ProcessEnv = process.env): void {
    const file = probeFile(environment);
    try {
        mkdirSync(path.dirname(file), { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify(probe) + '\n', { mode: 0o644 });
        renameSync(temporary, file);
    } catch { /* the report then says no Sprite has been checked yet */ }
}

export function readSpriteVisualPreviewProbe(environment: NodeJS.ProcessEnv = process.env): SpriteVisualPreviewProbe | undefined {
    try {
        const value = JSON.parse(readFileSync(probeFile(environment), 'utf8')) as Partial<SpriteVisualPreviewProbe>;
        const statuses = ['available', 'unavailable'];
        if (!statuses.includes(value.chromium as string) || !statuses.includes(value.ffmpeg as string) || typeof value.checkedAt !== 'string') return undefined;
        return value as SpriteVisualPreviewProbe;
    } catch {
        return undefined;
    }
}

function compareVersions(a: string, b: string): number {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    for (let index = 0; index < 3; index++) {
        const difference = (left[index] ?? 0) - (right[index] ?? 0);
        if (difference) return difference;
    }
    return 0;
}

/** What an agent image provides: the published image by release, anything else unknown. */
export function agentImageVisualPreviewTools(image: string, variable: string): VisualPreviewToolsReport {
    const custom = (detail: string): VisualPreviewToolsReport => ({
        images: 'unknown', video: 'unknown', source: 'agent-image',
        reason: `${detail} Previews need ${VISUAL_PREVIEW_IMAGE_REQUIREMENTS} in that image; without them runs finish without previews.`,
    });
    const reference = parseImageReference(image);
    if (!reference || reference.host !== DOCKER_HUB || reference.repository !== PUBLISHED_AGENT_REPOSITORY) {
        return custom(`${variable} ${image} is not a published ProPR agent image, so ProPR cannot tell whether it includes the preview tools.`);
    }
    const version = /^v?(\d+\.\d+\.\d+)$/.exec(reference.reference)?.[1];
    if (!version) {
        return custom(`${variable} ${image} does not name a ProPR release, so ProPR cannot tell whether it includes the preview tools (published images include them from ${VISUAL_PREVIEW_TOOLS_SINCE}).`);
    }
    if (compareVersions(version, VISUAL_PREVIEW_TOOLS_SINCE) < 0) {
        return {
            images: 'unavailable', video: 'unavailable', source: 'agent-image',
            reason: `${variable} ${image} predates ${VISUAL_PREVIEW_TOOLS_SINCE}, the first agent image with Chromium's system libraries and ffmpeg: headless Chromium cannot start there, so runs publish no previews. Use propr/agent:${VISUAL_PREVIEW_TOOLS_SINCE} or later.`,
        };
    }
    return {
        images: 'available', video: 'available', source: 'agent-image',
        reason: `${image} includes Chromium's system libraries and ffmpeg; each repository installs its own Playwright browser build.`,
    };
}

function spriteVisualPreviewTools(environment: NodeJS.ProcessEnv): VisualPreviewToolsReport {
    const probe = readSpriteVisualPreviewProbe(environment);
    if (!probe) {
        return { images: 'unknown', video: 'unknown', source: 'sprite-setup',
            reason: 'No Sprite has reported its preview tools yet: Sprite setup installs Chromium\'s system libraries and ffmpeg, and this report shows the result after the next Sprite is provisioned.' };
    }
    const images = probe.chromium;
    const video = probe.chromium === 'available' && probe.ffmpeg === 'available' ? 'available' : 'unavailable';
    const missing = [
        ...(probe.chromium === 'unavailable' ? ['Chromium\'s system libraries (headless Chromium cannot start, so neither screenshots nor recordings work)'] : []),
        ...(probe.ffmpeg === 'unavailable' ? ['ffmpeg with libx264 (recordings cannot be encoded as MP4 or GIF or shrunk under the caps)'] : []),
    ];
    return {
        images, video, source: 'sprite-setup',
        reason: missing.length
            ? `The Sprite set up at ${probe.checkedAt} is missing ${missing.join(' and ')}. The worker log has the setup warning; a failed apt step is retried when the next Sprite is provisioned.`
            : `The Sprite set up at ${probe.checkedAt} has Chromium's system libraries and ffmpeg.`,
    };
}

/** Preview tool availability on `runtime`, from the configuration and the latest Sprite setup probe; no network calls. */
export function readVisualPreviewTools(runtime: string, environment: NodeJS.ProcessEnv = process.env): VisualPreviewToolsReport {
    if (runtime === SPRITES_AGENT_RUNTIME) return spriteVisualPreviewTools(environment);
    if (runtime === FLY_MACHINES_AGENT_RUNTIME) {
        const image = environment.PROPR_FLY_IMAGE?.trim();
        if (!image) return { images: 'unknown', video: 'unknown', source: 'agent-image', reason: 'PROPR_FLY_IMAGE is not set.' };
        return agentImageVisualPreviewTools(image, 'PROPR_FLY_IMAGE');
    }
    if (runtime === DEFAULT_AGENT_RUNTIME) {
        return { images: 'unknown', video: 'unknown', source: 'agent-image',
            reason: `Depends on each agent's Docker image: the managed propr/agent images include Chromium's system libraries and ffmpeg from ${VISUAL_PREVIEW_TOOLS_SINCE}, and a custom image needs ${VISUAL_PREVIEW_IMAGE_REQUIREMENTS}. \`propr doctor\` checks the local agent image.` };
    }
    return { images: 'unknown', video: 'unknown', source: 'agent-image',
        reason: `Agent runtime "${runtime}" does not report preview tools; its agent environment needs ${VISUAL_PREVIEW_IMAGE_REQUIREMENTS}.` };
}
