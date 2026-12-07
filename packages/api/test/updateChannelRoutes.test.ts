import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Request, Response } from 'express';
import { FLY_DEV_AGENT_IMAGE_ENV, type Ancestry, type ChannelLookups } from '@propr/shared';
import { createUpdateChannelRoutes } from '../routes/updateChannelRoutes.js';

const RUNNING = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const digest = (character: string) => `sha256:${character.repeat(64)}`;

function lookups(ancestry: Ancestry = 'ahead'): ChannelLookups {
  return {
    latestDevBuild: async () => ({ sha: NEWER, tag: `dev-${NEWER}`, pushedAt: '2026-12-07T02:10:00Z' }),
    latestStableVersion: async () => '0.9.4',
    compare: async (base, head) => ({ status: ancestry, aheadBy: 5, behindBy: 0, url: `https://github.com/integry/propr/compare/${base}...${head}` }),
    digest: async repository => digest(repository.endsWith('/agent') ? 'c' : 'd'),
  };
}

function response() {
  const result: { status: number; body?: unknown } = { status: 200 };
  const res = {
    status(code: number) { result.status = code; return res; },
    json(body: unknown) { result.body = body; return res; },
  };
  return { res: res as unknown as Response, result };
}

function flyApi() {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown>; authorization?: string }> = [];
  const machine = { id: 'm1', region: 'iad', config: { image: 'docker.io/propr/app:0.9.4', env: { KEEP: '1' }, guest: { cpus: 1 } } };
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ method: init.method ?? 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined, authorization: headers?.Authorization });
    return new Response(JSON.stringify(machine), { status: 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const flyEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  FLY_APP_NAME: 'my-propr', FLY_MACHINE_ID: 'm1', PROPR_FLY_UPDATE_TOKEN: 'deploy-token', PROPR_FLY_API_TOKEN: 'agent-token', ...extra,
});

describe('update channel routes', () => {
  test('reports the running dev build and the latest nightly with ancestry', async () => {
    const routes = createUpdateChannelRoutes({
      env: flyEnv({ PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: RUNNING, PROPR_BUILD_DATE: '2026-12-06T02:00:00Z' }),
      lookups: lookups(), version: '0.9.4',
    });
    const { res, result } = response();
    await routes.getStatus({ query: {} } as unknown as Request, res);
    const body = result.body as { running: { label: string }; plan: { channel: string; aheadBy: number; decision: { allowed: boolean }; appImage: string } };
    assert.equal(body.running.label, 'dev @ aaaaaaa (2026-12-06)');
    assert.equal(body.plan.channel, 'dev');
    assert.equal(body.plan.aheadBy, 5);
    assert.equal(body.plan.decision.allowed, true);
    assert.equal(body.plan.appImage, `docker.io/propr/app:dev-${NEWER}@${digest('d')}`);
  });

  test('refuses dev → older stable with the migration explanation', async () => {
    const fly = flyApi();
    const { res, result } = response();
    await createUpdateChannelRoutes({ env: flyEnv({ PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: RUNNING }), lookups: lookups('behind'), fetchImpl: fly.fetchImpl })
      .applyUpdate({ body: { channel: 'stable' } } as Request, res);
    assert.equal(result.status, 409);
    assert.equal((result.body as { code: string }).code, 'MOVE_REFUSED');
    assert.match((result.body as { error: string }).error, /migrations the release lacks/);
    assert.equal(fly.calls.length, 0);
  });

  test('a dev update needs confirmation, then pins the Machine image and agent image by digest', async () => {
    const fly = flyApi();
    const routes = createUpdateChannelRoutes({ env: flyEnv(), lookups: lookups(), fetchImpl: fly.fetchImpl, version: '0.9.4' });

    const unconfirmed = response();
    await routes.applyUpdate({ body: { channel: 'dev' } } as Request, unconfirmed.res);
    assert.equal(unconfirmed.result.status, 428);
    assert.equal(fly.calls.length, 0);

    const confirmed = response();
    await routes.applyUpdate({ body: { channel: 'dev', confirm: true } } as Request, confirmed.res);
    assert.equal(confirmed.result.status, 202);
    const [get, post] = fly.calls;
    assert.equal(get.method, 'GET');
    assert.equal(post.method, 'POST');
    assert.equal(post.url, 'https://api.machines.dev/v1/apps/my-propr/machines/m1');
    assert.equal(post.authorization, 'Bearer deploy-token', 'uses the deploy token, never the agent runtime token');
    const config = post.body!.config as { image: string; env: Record<string, string>; guest: unknown };
    assert.equal(config.image, `docker.io/propr/app:dev-${NEWER}@${digest('d')}`);
    assert.equal(config.env[FLY_DEV_AGENT_IMAGE_ENV], `docker.io/propr/agent:dev-${NEWER}@${digest('c')}`);
    assert.equal(config.env.KEEP, '1');
    assert.deepEqual(config.guest, { cpus: 1 });
    assert.equal(post.body!.skip_launch, false);
    assert.equal((confirmed.result.body as { previousImage: string }).previousImage, 'docker.io/propr/app:0.9.4');
  });

  test('refuses without Fly or a deploy token', async () => {
    const offFly = response();
    await createUpdateChannelRoutes({ env: {}, lookups: lookups() }).applyUpdate({ body: { channel: 'dev', confirm: true } } as Request, offFly.res);
    assert.equal((offFly.result.body as { code: string }).code, 'NOT_ON_FLY');
    const noToken = response();
    await createUpdateChannelRoutes({ env: flyEnv({ PROPR_FLY_UPDATE_TOKEN: '' }), lookups: lookups() })
      .applyUpdate({ body: { channel: 'dev', confirm: true } } as Request, noToken.res);
    assert.equal((noToken.result.body as { code: string }).code, 'FLY_TOKEN_REQUIRED');
  });
});
