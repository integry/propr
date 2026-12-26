import assert from 'node:assert/strict';
import { after, beforeEach, describe, mock, test } from 'node:test';
import type { Request, Response } from 'express';
import * as core from '@propr/core';
import { AGENT_TANK_ORIGIN_ERROR, isAgentTankOrigin } from '@propr/shared';
import type { createConfigRoutes } from '../routes/configRoutes.js';
import type { McpTool, ToolDeps } from '../mcp/tools.js';
import type { McpPrincipal } from '../mcp/policy.js';

const savedSettings: unknown[] = [];
const published: Array<{ eventType: string; accountChanged?: boolean }> = [];
let previousSettings = { mode: 'disabled', url: 'http://agent-tank.test' };

await mock.module('@propr/core', {
  namedExports: {
    ...core,
    loadAgentTankSettings: async () => previousSettings,
    saveAgentTankSettings: async (settings: unknown) => { savedSettings.push(settings); },
    getEventPublisher: () => ({
      publishUsageUpdate: async (payload: { accountChanged?: boolean } = {}) => {
        published.push({ eventType: 'usage:update', ...payload });
        return true;
      },
    }),
  },
});

const { createAgentTankRoutes } = await import('../routes/configRoutesAgentTank.js');
const { addConfigurationTools } = await import('../mcp/toolsConfiguration.js');
const { executeTool } = await import('../mcp/tools.js');
const { classifyError } = await import('../mcp/errorEnvelope.js');

after(async () => core.closeConnection());

function responseRecorder(): { response: Response; body: () => unknown; statusCode: () => number } {
  let body: unknown;
  let statusCode = 200;
  const response = {
    json(payload: unknown) { body = payload; return response; },
    status(code: number) { statusCode = code; return response; },
  } as unknown as Response;
  return { response, body: () => body, statusCode: () => statusCode };
}

const invalidOrigins = [
  'tank.example', 'tank.example:3456', 'https://[', 'https://tank.example/path',
  'https://tank.example?view=test', 'https://tank.example#section',
  'ftp://tank.example', 'https://demo:fixture@tank.example',
] as const;

describe('agent tank settings publishing', { concurrency: false }, () => {
  beforeEach(() => {
    savedSettings.length = 0;
    published.length = 0;
  });

  test('tells open sidebars that the integration was enabled', async () => {
    previousSettings = { mode: 'disabled', url: 'http://agent-tank.test' };
    const { response, body } = responseRecorder();

    await createAgentTankRoutes().postAgentTankSettings(
      { body: { enabled: true, url: 'http://agent-tank.test' } } as Request,
      response,
    );

    assert.deepEqual(body(), { success: true });
    assert.deepEqual(savedSettings, [{ mode: 'external', url: 'http://agent-tank.test' }]);
    assert.deepEqual(published, [{ eventType: 'usage:update', accountChanged: true }]);
  });

  test('tells them about a disable too, so the widget can leave', async () => {
    previousSettings = { mode: 'external', url: 'http://agent-tank.test' };
    const { response, body } = responseRecorder();

    await createAgentTankRoutes().postAgentTankSettings(
      { body: { enabled: false, url: 'http://agent-tank.test' } } as Request,
      response,
    );

    assert.deepEqual(body(), { success: true });
    assert.deepEqual(savedSettings, [{ mode: 'disabled', url: 'http://agent-tank.test' }]);
    assert.deepEqual(published, [{ eventType: 'usage:update', accountChanged: true }]);
  });

  test('an unchanged mode and URL refreshes readings without claiming an account change', async () => {
    previousSettings = { mode: 'external', url: 'http://agent-tank.test' };
    const { response, body } = responseRecorder();

    await createAgentTankRoutes().postAgentTankSettings(
      { body: { enabled: true, url: 'http://agent-tank.test' } } as Request,
      response,
    );

    assert.deepEqual(body(), { success: true });
    assert.deepEqual(published, [{ eventType: 'usage:update' }]);
  });

  test('REST rejects malformed or non-origin URLs without saving or publishing', async () => {
    previousSettings = { mode: 'disabled', url: 'https://saved.example' };
    const routes = createAgentTankRoutes();
    for (const url of [...invalidOrigins, 123, null]) {
      const { response, body, statusCode } = responseRecorder();
      await routes.postAgentTankSettings({ body: { mode: 'external', url } } as Request, response);
      assert.equal(statusCode(), 400);
      assert.deepEqual(body(), { error: AGENT_TANK_ORIGIN_ERROR });
    }
    const blank = responseRecorder();
    await routes.postAgentTankSettings({ body: { mode: 'external', url: '  ' } } as Request, blank.response);
    assert.equal(blank.statusCode(), 400);
    assert.deepEqual(blank.body(), { error: 'url is required when mode is "external"' });
    assert.deepEqual(savedSettings, []);
    assert.deepEqual(published, []);
  });

  test('REST keeps valid saved URLs and inactive blank settings, refusing activation of an invalid legacy URL', async () => {
    const routes = createAgentTankRoutes();
    previousSettings = { mode: 'disabled', url: 'https://saved.example:3443' };
    const saved = responseRecorder();
    await routes.postAgentTankSettings({ body: { enabled: true } } as Request, saved.response);
    assert.equal(saved.statusCode(), 200);
    assert.deepEqual(savedSettings.at(-1), { mode: 'external', url: 'https://saved.example:3443' });
    const bundled = responseRecorder();
    await routes.postAgentTankSettings({ body: { mode: 'bundled', url: '' } } as Request, bundled.response);
    assert.equal(bundled.statusCode(), 200);
    assert.deepEqual(savedSettings.at(-1), { mode: 'bundled', url: 'https://saved.example:3443' });
    const changed = responseRecorder();
    await routes.postAgentTankSettings({ body: { mode: 'external', url: ' https://tank.example:9443/ ' } } as Request, changed.response);
    assert.equal(changed.statusCode(), 200);
    assert.deepEqual(savedSettings.at(-1), { mode: 'external', url: 'https://tank.example:9443/' });

    savedSettings.length = 0;
    published.length = 0;
    previousSettings = { mode: 'disabled', url: 'tank.example' };
    const invalidSaved = responseRecorder();
    await routes.postAgentTankSettings({ body: { mode: 'external' } } as Request, invalidSaved.response);
    assert.equal(invalidSaved.statusCode(), 400);
    assert.deepEqual(invalidSaved.body(), { error: AGENT_TANK_ORIGIN_ERROR });
    assert.deepEqual(savedSettings, []);
    assert.deepEqual(published, []);
    const disabled = responseRecorder();
    await routes.postAgentTankSettings({ body: { mode: 'disabled' } } as Request, disabled.response);
    assert.equal(disabled.statusCode(), 200);
    assert.deepEqual(savedSettings, [{ mode: 'disabled', url: 'tank.example' }]);
    // Existing UI/CLI clients send the saved URL when switching out of external
    // mode. Retaining that exact value must not prevent switching it off.
    for (const mode of ['disabled', 'bundled']) {
      savedSettings.length = 0;
      published.length = 0;
      const inactive = responseRecorder();
      await routes.postAgentTankSettings({ body: { mode, url: 'tank.example' } } as Request, inactive.response);
      assert.equal(inactive.statusCode(), 200);
      assert.deepEqual(savedSettings, [{ mode, url: 'tank.example' }]);
      savedSettings.length = 0;
      published.length = 0;
      const newlyInvalid = responseRecorder();
      await routes.postAgentTankSettings({ body: { mode, url: 'different.example' } } as Request, newlyInvalid.response);
      assert.equal(newlyInvalid.statusCode(), 400);
      assert.deepEqual(newlyInvalid.body(), { error: AGENT_TANK_ORIGIN_ERROR });
      assert.deepEqual(savedSettings, []);
      assert.deepEqual(published, []);
    }
  });

  test('MCP executeTool classifies malformed provider arguments as validation errors before the settings workflow', async () => {
    previousSettings = { mode: 'disabled', url: 'https://saved.example' };
    const rows: unknown[] = [];
    // Only the best-effort MCP access log is used by a pre-dispatch failure.
    const query = {
      async insert(row: unknown) { rows.push(row); },
      where() { return this; }, clone() { return this; }, orderBy() { return this; },
      offset() { return this; }, limit() { return this; },
      async first() { return undefined; }, async delete() { return 0; },
      async count() { return [{ count: rows.length }]; },
    };
    const deps = { db: () => query, policy: { requireScope: () => assert.fail('invalid input reached authorization') } } as unknown as ToolDeps;
    const principal = { user: { id: 'fixture' }, grant: { id: 'fixture-grant' }, authorization: {}, scopes: ['manage'] } as unknown as McpPrincipal;
    const tools: McpTool[] = [];
    addConfigurationTools(tools, deps, createAgentTankRoutes() as unknown as ReturnType<typeof createConfigRoutes>);
    const tool = tools.find(candidate => candidate.name === 'update_provider_policy')!;
    for (const url of invalidOrigins) {
      await assert.rejects(executeTool(tool, { mode: 'external', url, idempotencyKey: 'fixture-key' }, principal, deps), error => {
        const envelope = classifyError(error, { sideEffectsPossible: false });
        assert.equal(envelope.code, 'INVALID_INPUT');
        assert.equal(envelope.status, 400);
        assert.equal(envelope.stage, 'validation');
        assert.deepEqual(envelope.details?.issues, [{ path: ['url'], message: AGENT_TANK_ORIGIN_ERROR }]);
        return true;
      });
    }
    assert.equal(rows.length, invalidOrigins.length);
    assert.deepEqual(savedSettings, []);
    assert.deepEqual(published, []);
    for (const url of ['http://tank.example:3456', 'https://tank.example', 'https://tank.example:9443/']) {
      assert.equal(isAgentTankOrigin(url), true);
      assert.equal(tool.schema.safeParse({ mode: 'external', url, idempotencyKey: 'fixture-key' }).success, true);
    }
    const args = tool.schema.parse({ mode: 'external', url: 'https://tank.example:9443/', idempotencyKey: 'fixture-key' });
    // Run the parsed workflow with the fake config service; no external calls.
    await tool.run({ principal, args });
    assert.deepEqual(savedSettings, [{ mode: 'external', url: 'https://tank.example:9443' }]);
  });
});
