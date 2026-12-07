import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { FLY_DEV_AGENT_IMAGE_ENV } from '@propr/shared';
import { flyConfig } from '../src/agents/runtime/fly/config.js';

const RUNNING = 'a'.repeat(40);
const digest = `sha256:${'c'.repeat(64)}`;
const base = { PROPR_FLY_API_TOKEN: 'tok', PROPR_FLY_APP: 'agents', PROPR_FLY_IMAGE: 'propr/agent:0.9.4' };

describe('Fly Machines agent image on the Development channel (#4119)', () => {
    test('a release keeps the configured agent image', () => {
        assert.equal(flyConfig({ ...base }).image, 'propr/agent:0.9.4');
    });

    test('a dev build runs the agent built from the same commit, pinned by the updater', () => {
        const dev = { ...base, PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: RUNNING };
        assert.equal(flyConfig(dev).image, `docker.io/propr/agent:dev-${RUNNING}`);
        const pinned = `docker.io/propr/agent:dev-${RUNNING}@${digest}`;
        assert.equal(flyConfig({ ...dev, [FLY_DEV_AGENT_IMAGE_ENV]: pinned }).image, pinned);
    });

    test('a custom agent image is left to the operator', () => {
        const custom = `registry.fly.io/agents@${digest}`;
        assert.equal(flyConfig({ ...base, PROPR_FLY_IMAGE: custom, PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: RUNNING }).image, custom);
    });

    test('Sprites provisioning never pins a release agent version', () => {
        // Sprites install the CLIs pinned in the app image's own Dockerfile.agent
        // (spritesCliPins.ts), so a dev app provisions dev-matching Sprites.
        const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/agents/runtime/sprites');
        for (const file of readdirSync(dir).filter(name => name.endsWith('.ts'))) {
            const source = readFileSync(path.join(dir, file), 'utf8');
            assert.doesNotMatch(source, /PROPR_VERSION|propr\/agent:/, `${file} must not pin a released agent`);
        }
    });
});
