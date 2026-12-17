import type { AgentType } from './modelDefinitions.js';

// This is a ProPR launch policy, not a project/user setting or an MCP
// allowlist. It stops Claude Code fetching its sign-in account's connectors.
// Anthropic documents both controls: https://code.claude.com/docs/en/mcp#disable-claude-ai-connectors
const BLOCK_ACCOUNT_CONNECTORS = Object.freeze({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
const NO_CONNECTOR_POLICY = Object.freeze({});

export function claudeCodeConnectorEnvironment(type?: AgentType): Readonly<Record<string, string>> {
  return type === 'claude' ? BLOCK_ACCOUNT_CONNECTORS : NO_CONNECTOR_POLICY;
}

// Inline CLI settings do not modify any credential-store or project files.
// The restrictive true applies across settings scopes. The startup env also
// covers older Claude Code versions that recognize only the environment switch.
export const CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS = Object.freeze(['--settings', '{"disableClaudeAiConnectors":true}'] as const);
