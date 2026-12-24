import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { dirname } from 'node:path';
import { parse } from 'yaml';

const production = ['Dockerfile.agent', 'docker/Dockerfile.app.prod', 'docker/Dockerfile.launcher', 'docker/Dockerfile.node',
    'docs/Dockerfile', 'packages/api/Dockerfile.prod', 'propr-ui/Dockerfile'];
const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const fromPattern = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/gmi;
const pinnedBase = /^(node:(?:24-slim|24-alpine|22\.\d+\.\d+-bookworm-slim)|ghcr\.io\/astral-sh\/uv:\d+\.\d+\.\d+)@sha256:[a-f0-9]{64}$/;
const optionalFallback = /^\$\{(UV_IMAGE|AGENT_NODE_IMAGE):-(uv-pinned|node-pinned)\}$/;

/** A literal stage is a dependency-update target. Dynamic FROMs must resolve
 * to an already declared pinned stage by default, not an external mutable tag. */
function validateProductionBases(source) {
    const stages = new Map();
    const pins = [];
    for (const [, ref, name] of source.matchAll(fromPattern)) {
        const fallback = optionalFallback.exec(ref);
        if (pinnedBase.test(ref)) pins.push(ref);
        else if (fallback) {
            const [, arg, pinned] = fallback;
            assert.equal(pinned, arg === 'UV_IMAGE' ? 'uv-pinned' : 'node-pinned');
            assert.ok(pinnedBase.test(stages.get(pinned) ?? ''), `missing earlier literal default for ${arg}`);
            assert.match(source, arg === 'UV_IMAGE'
                ? /^ARG UV_IMAGE=\$\{UV_VERSION:\+ghcr\.io\/astral-sh\/uv:\$\{UV_VERSION\}\}$/m
                : /^ARG AGENT_NODE_IMAGE=\$\{AGENT_NODE_VERSION:\+node:\$\{AGENT_NODE_VERSION\}-bookworm-slim\}$/m);
        } else assert.ok(ref.toLowerCase() === 'scratch' || stages.has(ref.toLowerCase()), `unreviewed or unpinned external base ${ref}`);
        if (name) stages.set(name.toLowerCase(), ref);
    }
    assert.ok(pins.length > 0);
    assert.equal([...source.matchAll(/^FROM\s+/gmi)].length, [...source.matchAll(fromPattern)].length, 'every FROM is examined');
    return pins;
}

describe('production base image pinning', () => {
    for (const file of production) test(`${file} has no unpinned default external FROM`, () => validateProductionBases(read(file)));
    test('rejects mutable default ref, missing fallback stage, or platform-specific override wired into defaults', () => {
        assert.throws(() => validateProductionBases('FROM node:24-slim AS base\n'));
        assert.throws(() => validateProductionBases('FROM ${UV_IMAGE:-uv-pinned} AS uv-bin\n'));
        const valid = read('Dockerfile.agent');
        assert.throws(() => validateProductionBases(valid.replace('ARG UV_IMAGE=${UV_VERSION:+ghcr.io/astral-sh/uv:${UV_VERSION}}', 'ARG UV_IMAGE=ghcr.io/astral-sh/uv:latest')));
    });
    test('agent exact Node version and final-stage checks stay consistent with literal default and optional version override', () => {
        const agent = read('Dockerfile.agent');
        const version = /^ARG AGENT_NODE_DEFAULT_VERSION=(\d+\.\d+\.\d+)$/m.exec(agent)?.[1];
        assert.ok(version);
        assert.match(agent, /^ARG AGENT_NODE_VERSION$/m);
        assert.ok(agent.includes(`node:${version}-bookworm-slim@sha256:`));
        assert.equal([...agent.matchAll(/^ARG AGENT_NODE_VERSION=\$\{AGENT_NODE_DEFAULT_VERSION\}$/gm)].length, 2);
        assert.match(agent, /test "\$NODE_VERSION" = "\$AGENT_NODE_VERSION"/);
        assert.match(agent, /NODE_VERSION=\$\{AGENT_NODE_VERSION\}/);
        assert.match(agent, /^ARG AGENT_PLATFORM=linux\/amd64$/m);
    });
    test('Dependabot update config covers literal base stages only across the five production directories', () => {
        const config = parse(read('.github/dependabot.yml'));
        assert.equal(config.version, 2);
        assert.equal(config.updates.length, 1);
        const update = config.updates[0];
        assert.equal(update['package-ecosystem'], 'docker');
        const directories = [...new Set(production.map(file => dirname('/' + file)))].sort();
        assert.deepEqual([...update.directories].sort(), directories);
        assert.deepEqual(update.allow.map(item => item['dependency-name']).sort(), ['astral-sh/uv', 'ghcr.io/astral-sh/uv', 'node']);
        assert.deepEqual(update['exclude-paths'], ['**/*.yml', '**/*.yaml']);
        assert.deepEqual(update.ignore, [{ 'dependency-name': '*', 'update-types': ['version-update:semver-major', 'version-update:semver-minor', 'version-update:semver-patch'] }]);
        assert.equal(update.schedule.interval, 'weekly');
        assert.equal(config.registries, undefined);
        assert.equal(update['insecure-external-code-execution'], undefined);
    });
});
