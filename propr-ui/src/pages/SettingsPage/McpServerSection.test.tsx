import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { McpAdminResponse } from '../../api/adminMcpApi';

const api = vi.hoisted(() => ({
  getMcpAdminSettings: vi.fn(),
  updateMcpAdminSettings: vi.fn(),
  revokeAllMcpConnections: vi.fn(),
}));

vi.mock('../../api/adminMcpApi', async importOriginal => ({
  ...await importOriginal<typeof import('../../api/adminMcpApi')>(),
  ...api,
}));
vi.mock('../../contexts/DemoModeContext', () => ({ useDemoMode: () => ({ isDemoMode: false }) }));

import McpServerSection from './McpServerSection';

function tunnelResponse(overrides: Partial<McpAdminResponse['status']> = {}, connectEnabled = true): McpAdminResponse {
  return {
    status: {
      enabled: connectEnabled,
      tunnelMode: true,
      connectEnabled,
      origin: 'https://t-abc.propr.dev',
      resource: 'https://t-abc.propr.dev/api/mcp',
      connectResource: 'https://mcp.propr.dev/mcp',
      connectAvailable: true,
      connectMcp: 'registered',
      scopeCeiling: ['read', 'plan', 'review'],
      ...overrides,
    },
    settings: { enabled: false, scopeCeiling: ['read', 'plan', 'review'], connectEnabled },
    scopes: ['read', 'plan', 'publish', 'execute', 'review', 'merge', 'deploy', 'manage'],
  };
}

describe('McpServerSection in hosted UI tunnel mode', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  test('shows the Connect toggle, registration status and the public Connect URL', async () => {
    api.getMcpAdminSettings.mockResolvedValue(tunnelResponse());
    render(<McpServerSection />, { wrapper: MemoryRouter });

    const toggle = await screen.findByLabelText('Allow MCP clients through ProPR Connect');
    expect(toggle).toBeChecked();
    expect(screen.queryByLabelText('Enable MCP server')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Connected');
    expect(screen.getByText('https://mcp.propr.dev/mcp')).toBeInTheDocument();
    expect(screen.getByText('Reachable from the internet at https://mcp.propr.dev/mcp. Clients sign in with OAuth.')).toBeVisible();
    expect(screen.queryByText('View connected apps →')).toBeNull();
  });

  test('turning the toggle off saves connectEnabled=false', async () => {
    api.getMcpAdminSettings.mockResolvedValue(tunnelResponse());
    api.updateMcpAdminSettings.mockResolvedValue({ status: tunnelResponse({ enabled: false, connectEnabled: false, connectMcp: 'disabled' }, false).status });
    render(<McpServerSection />, { wrapper: MemoryRouter });

    fireEvent.click(await screen.findByLabelText('Allow MCP clients through ProPR Connect'));

    await waitFor(() => expect(api.updateMcpAdminSettings).toHaveBeenCalledWith({ connectEnabled: false }));
    await waitFor(() => expect(screen.getByLabelText('Allow MCP clients through ProPR Connect')).not.toBeChecked());
    expect(screen.getAllByRole('status')[0]).toHaveTextContent('Disabled');
  });

  test('reports a registration failure and a missing key without secrets', async () => {
    api.getMcpAdminSettings.mockResolvedValue(tunnelResponse({ enabled: false, connectMcp: 'failed:KEY_MISSING', setupError: 'KEY_MISSING' }));
    render(<McpServerSection />, { wrapper: MemoryRouter });

    expect(await screen.findByText('Setup required')).toBeInTheDocument();
    expect(screen.getByText(/persisted MCP encryption key is missing or changed/)).toBeInTheDocument();
  });

  test('an explicit MCP_CONNECT_TRUST=false opt-out reads as disabled by configuration, not registering', async () => {
    api.getMcpAdminSettings.mockResolvedValue(tunnelResponse({
      enabled: true, connectAvailable: false, connectResource: undefined, connectMcp: 'disabled', connectTrustDisabled: true,
    }));
    render(<McpServerSection />, { wrapper: MemoryRouter });

    const toggle = await screen.findByLabelText('Allow MCP clients through ProPR Connect');
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Disabled by configuration');
    expect(screen.queryByText('Registering')).toBeNull();
    expect(screen.getByText(/MCP_CONNECT_TRUST=false turns off MCP through ProPR Connect, and this setting cannot override it/)).toBeInTheDocument();
    expect(screen.queryByText(/no extra setup/)).toBeNull();
    expect(screen.queryByText('https://mcp.propr.dev/mcp')).toBeNull();
  });
});

describe('McpServerSection external access', () => {
  test('shows the OAuth connection status for an enabled Fly instance', async () => {
    const response = tunnelResponse();
    api.getMcpAdminSettings.mockResolvedValue({
      ...response,
      status: { enabled: true, operatorForced: 'on', resource: 'https://propr-example.fly.dev/api/mcp', scopeCeiling: ['read'] },
    });
    render(<McpServerSection />);

    expect(await screen.findByText('Reachable from the internet at https://propr-example.fly.dev/api/mcp. Clients sign in with OAuth.')).toBeVisible();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  test('explains why clients cannot connect without a public HTTPS URL', async () => {
    const response = tunnelResponse();
    api.getMcpAdminSettings.mockResolvedValue({
      ...response,
      status: { enabled: false, missingHttpsOrigin: true, scopeCeiling: ['read'] },
    });
    render(<McpServerSection />);

    expect(await screen.findByText(/External clients can’t connect because this instance has no public HTTPS URL/)).toBeVisible();
    expect(screen.queryByText('Connection URL')).not.toBeInTheDocument();
  });
});
