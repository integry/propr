import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AGENT_LOGIN_DESCRIPTORS } from '@propr/shared';
import { closeConnection, type AgentConfig } from '@propr/core';
import { buildAgentLoginCreateArgs } from '../services/agentLoginDocker.js';

after(closeConnection);

test('Claude Code Docker sign-in blocks account connectors without changing the credential flow', () => {
  const config: AgentConfig = {
    id: 'fixture', alias: 'fixture', type: 'claude', enabled: true,
    configPath: '/tmp/claude-account', dockerImage: 'fixture', supportedModels: [],
  };
  const descriptor = { ...AGENT_LOGIN_DESCRIPTORS.claude, environment: {
    ...AGENT_LOGIN_DESCRIPTORS.claude.environment, ENABLE_CLAUDEAI_MCP_SERVERS: 'true',
  } };
  const args = buildAgentLoginCreateArgs(config, descriptor, '/tmp/claude-account', 'claude-login');
  assert.deepEqual(args.filter(value => value.startsWith('ENABLE_CLAUDEAI_MCP_SERVERS=')), ['ENABLE_CLAUDEAI_MCP_SERVERS=false']);
  assert.ok(args.includes('CLAUDE_CODE_FULL_SIGN_IN_LINK=1'));
  assert.deepEqual(args.slice(-5), ['claude', '--settings', '{"disableClaudeAiConnectors":true}', 'auth', 'login']);
});
