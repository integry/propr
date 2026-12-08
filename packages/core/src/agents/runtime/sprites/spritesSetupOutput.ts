import logger from '../../../utils/logger.js';
import { parseSpriteVisualPreviewProbe, recordSpriteVisualPreviewProbe } from '../visualPreviewTools.js';

const WARNING_PREFIX = 'ProPR Sprite setup: Warning: ';

/**
 * Handles what scripts/sprites-agent-setup.sh reports on stderr: each
 * `Warning:` line goes to the worker log, and the visual preview tool probe
 * is saved for the API's capability report, so a failed Chromium/ffmpeg step
 * is visible there instead of previews silently going missing.
 */
export function reportSpriteSetupOutput(spriteName: string, stderr: string): void {
    stderr.split('\n').filter(line => line.startsWith(WARNING_PREFIX))
        .forEach(line => logger.warn({ sprite: spriteName }, line.slice(WARNING_PREFIX.length)));
    const previewTools = parseSpriteVisualPreviewProbe(stderr);
    if (previewTools) recordSpriteVisualPreviewProbe(previewTools);
}
