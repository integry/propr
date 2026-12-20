interface SetupSnippet {
  label: string;
  content: (url: string) => string;
}

interface McpClientSetup {
  id: string;
  name: string;
  instruction: string;
  signIn: string;
  snippets: SetupSnippet[];
  version?: string;
  docs?: string;
  requiresPublicUrl?: boolean;
}

// Keep ordinary origins easy to read and quote URLs containing shell metacharacters.
function shellArgument(value: string): string {
  return /^[a-z0-9._:/-]+$/i.test(value) ? value : `'${value.replace(/'/g, "'\"'\"'")}'`;
}

export const mcpClients: McpClientSetup[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    instruction: 'Run this command in the terminal from the project where you want to use ProPR.',
    signIn: 'Open Claude Code, run /mcp, then select propr to sign in.',
    snippets: [{ label: 'Terminal', content: url => `claude mcp add --transport http propr ${shellArgument(url)}` }],
    version: 'Claude Code 2.1.352',
    docs: 'https://code.claude.com/docs/en/mcp',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    instruction: 'Run the terminal command or add the Streamable HTTP server to your Codex config.',
    signIn: 'Run codex mcp login propr if the add command has not already opened browser sign-in. Start a new Codex session and run /mcp to see the server.',
    snippets: [
      { label: 'Terminal', content: url => `codex mcp add propr --url ${shellArgument(url)}` },
      { label: '~/.codex/config.toml', content: url => `[mcp_servers.propr]\nurl = ${JSON.stringify(url)}` },
    ],
    version: 'Codex CLI 0.179.0',
    docs: 'https://developers.openai.com/codex/mcp',
  },
  {
    id: 'claude',
    name: 'Claude.ai / Desktop',
    instruction: 'In Claude, open Customize → Connectors and add a custom connector named ProPR. Paste this URL as the remote MCP server.',
    signIn: 'Select Connect and complete sign-in. For a managed Claude workspace, ask an owner to add the connector first.',
    snippets: [{ label: 'Remote MCP server URL', content: url => url }],
    version: 'Claude custom connectors (December 2026)',
    docs: 'https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp',
    requiresPublicUrl: true,
  },
  {
    id: 'cursor',
    name: 'Cursor',
    instruction: 'Add the propr entry to mcpServers in your user or project MCP configuration.',
    signIn: 'Open Cursor Settings → Tools & MCP, then connect to propr and complete browser sign-in.',
    snippets: [{ label: '~/.cursor/mcp.json', content: url => JSON.stringify({ mcpServers: { propr: { url } } }, null, 2) }],
    version: 'Cursor 2.x',
    docs: 'https://cursor.com/docs/mcp',
  },
  {
    id: 'vscode',
    name: 'VS Code (Copilot)',
    instruction: 'Add the propr entry to servers in your workspace config or run MCP: Open User Configuration from the Command Palette.',
    signIn: 'Run MCP: List Servers, select propr, then start the server and follow the sign-in prompt.',
    snippets: [{ label: '.vscode/mcp.json', content: url => JSON.stringify({ servers: { propr: { type: 'http', url } } }, null, 2) }],
    version: 'VS Code 1.123',
    docs: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    instruction: 'Add the propr entry to mcpServers in your Gemini settings.',
    signIn: 'Restart Gemini CLI and run /mcp auth propr to sign in.',
    snippets: [{ label: '~/.gemini/settings.json', content: url => JSON.stringify({ mcpServers: { propr: { httpUrl: url, oauth: { enabled: true } } } }, null, 2) }],
    version: 'Gemini CLI 0.63',
    docs: 'https://geminicli.com/docs/tools/mcp-server/',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    instruction: 'Add the propr entry under mcp.servers in your OpenCode project config.',
    signIn: 'Run opencode mcp auth propr to sign in, then opencode mcp list to check its status.',
    snippets: [{ label: 'opencode.jsonc', content: url => JSON.stringify({ mcp: { servers: { propr: { type: 'remote', url } } } }, null, 2) }],
    version: 'OpenCode 2.6.5',
    docs: 'https://opencode.ai/docs/mcp-servers/',
  },
  {
    id: 'other',
    name: 'Other MCP clients',
    instruction: 'Add ProPR as a remote MCP server in a client that supports Streamable HTTP and OAuth.',
    signIn: 'Follow your client’s sign-in prompt and grant the repository access and permissions it needs.',
    snippets: [{ label: 'MCP server URL', content: url => url }],
  },
];
