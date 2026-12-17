import assert from 'node:assert/strict';
import { after, afterEach, describe, test } from 'node:test';
import type { FlatRequest } from '../requestTypes.js';
import { closeConnection, shutdownQueue } from '@propr/core';
import { createAgentLoginRoutes } from '../routes/agentLoginRoutes.js';
import { agent, fakeChild, managers, managerWith, responseRecorder } from './agentLoginTestHelpers.js';

afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.close()));
});

after(async () => {
  await closeConnection();
  await shutdownQueue();
});

describe('agent login routes', () => {
  test('starts and returns only the requesting user login session', async () => {
    const child = fakeChild();
    const manager = managerWith(child);
    const routes = createAgentLoginRoutes({
      sessionManager: manager,
      resolveAgent: async id => id === 'codex-1' ? agent() : undefined,
    });
    const startedResponse = responseRecorder();

    await routes.startLogin({
      params: { agentId: 'codex-1' },
      user: { username: 'owner' },
    } as unknown as FlatRequest, startedResponse.response);

    assert.equal(startedResponse.record.status, 202);
    const session = startedResponse.record.body as { id: string; status: string };
    assert.equal(session.status, 'running');

    const otherResponse = responseRecorder();
    await routes.getLogin({
      params: { agentId: 'codex-1', sessionId: session.id },
      user: { username: 'other-user' },
    } as unknown as FlatRequest, otherResponse.response);

    assert.equal(otherResponse.record.status, 404);
    assert.deepEqual(otherResponse.record.body, { error: 'Agent login session not found' });
  });

  test('accepts the same agent alias on start and follow-up calls, including while disabled', async () => {
    const manager = managerWith(fakeChild());
    const disabledAgent = agent({ enabled: false, alias: 'codex-work' });
    const routes = createAgentLoginRoutes({
      sessionManager: manager,
      resolveAgent: async id => (
        id === disabledAgent.id || id === disabledAgent.alias ? disabledAgent : undefined
      ),
    });
    const startedResponse = responseRecorder();

    await routes.startLogin({
      params: { agentId: disabledAgent.alias },
      user: { username: 'owner' },
    } as unknown as FlatRequest, startedResponse.response);
    const session = startedResponse.record.body as { id: string; status: string };
    assert.equal(session.status, 'running');

    const getResponse = responseRecorder();
    await routes.getLogin({
      params: { agentId: disabledAgent.alias, sessionId: session.id },
      user: { username: 'owner' },
    } as unknown as FlatRequest, getResponse.response);
    assert.equal(getResponse.record.status, 200);
    assert.equal((getResponse.record.body as { agentId: string }).agentId, disabledAgent.id);
  });

  test('rejects interactive login for an unsupported agent type', async () => {
    const manager = managerWith(fakeChild());
    const routes = createAgentLoginRoutes({
      sessionManager: manager,
      resolveAgent: async () => agent({
        id: 'vibe-1',
        type: 'vibe',
        alias: 'vibe',
        configPath: '/tmp/propr-test-vibe',
      }),
    });
    const { response, record } = responseRecorder();

    await routes.startLogin({
      params: { agentId: 'vibe-1' },
      user: { username: 'owner' },
    } as unknown as FlatRequest, response);

    assert.equal(record.status, 400);
    assert.deepEqual(record.body, { error: 'vibe does not support interactive login' });
  });
});
