import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentExecutionCapabilities, AgentExecutionRuntimeCapability } from '@propr/shared';
import { ActiveRuntimeNotes, FlyBetaNotice, RuntimeBetaBadge } from './AgentExecutionRuntime';
import { useAgentExecutionCapabilities } from '../hooks/useAgentExecutionCapabilities';

vi.mock('../hooks/useAgentExecutionCapabilities', () => ({
  useAgentExecutionCapabilities: vi.fn(),
  dismissFlyBeta: vi.fn(),
}));

const docker: AgentExecutionRuntimeCapability = {
  runtime: 'docker', bindMounts: true, goals: true, playgroundWithoutRepository: true,
  restrictedNetwork: 'proxy', runtimePackages: true, mcpPrivateNetwork: true,
  mcpReachableUrl: true, mcpReverseForward: false, reattach: true, workspaceTransports: ['bind'],
  extensions: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true }, agentTypes: ['codex'],
  cliVersion: 'selectable',
};
const fly: AgentExecutionRuntimeCapability = {
  ...docker, runtime: 'fly-machines', goals: false, restrictedNetwork: 'refused', mcpPrivateNetwork: false,
};
const summary = (runtime: AgentExecutionRuntimeCapability, flyBeta = false, flyBetaDismissed = false): AgentExecutionCapabilities => ({
  defaultRuntime: runtime.runtime, activeRuntimes: [runtime.runtime], runtimes: [runtime], agents: [], flyBeta, flyBetaDismissed,
});

beforeEach(() => {
  vi.mocked(useAgentExecutionCapabilities).mockReset();
});

describe('runtime capability notes', () => {
  it.each([
    ['goals', /Goals need Docker with a bind-mounted workspace/],
    ['network', /Fly Machines refuses restricted-network runs/],
    ['repository-network', /Set the repository’s network mode in .propr\/workflow.yml/],
    ['mcp', /Fly Machines cannot join the private Docker network/],
  ] as const)('shows the %s reason on Fly Machines and has no note on Docker', (feature, reason) => {
    vi.mocked(useAgentExecutionCapabilities).mockReturnValue(summary(fly));
    const view = render(<ActiveRuntimeNotes feature={feature} />);
    expect(screen.getByRole('note')).toHaveTextContent(reason);
    expect(screen.getByRole('link', { name: 'Runtime capabilities' })).toBeVisible();
    vi.mocked(useAgentExecutionCapabilities).mockReturnValue(summary(docker));
    view.rerender(<ActiveRuntimeNotes feature={feature} />);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('shows the Sprites DNS allowlist, and shows a package hint only if the descriptor refuses packages', () => {
    const sprites = { ...fly, runtime: 'sprites', restrictedNetwork: 'dns-allowlist' } as const;
    vi.mocked(useAgentExecutionCapabilities).mockReturnValue(summary(sprites));
    const view = render(<><ActiveRuntimeNotes feature="network" /><ActiveRuntimeNotes feature="runtime-packages" /></>);
    expect(screen.getByRole('note')).toHaveTextContent(/Sprites enforces restricted networking through a DNS allowlist/);
    vi.mocked(useAgentExecutionCapabilities).mockReturnValue(summary({ ...sprites, runtimePackages: false }));
    view.rerender(<ActiveRuntimeNotes feature="runtime-packages" />);
    expect(screen.getByRole('note')).toHaveTextContent(/Sprites cannot install instance runtime packages/);
  });
});

it('shows the notice on Docker when deployed on Fly, and only badges the remote runtimes', () => {
  vi.mocked(useAgentExecutionCapabilities).mockReturnValue(summary(docker, true, true));
  render(<><FlyBetaNotice /><FlyBetaNotice dashboard /><RuntimeBetaBadge runtime="docker" /><RuntimeBetaBadge runtime="sprites" /></>);
  expect(screen.getByRole('complementary', { name: 'Fly.io beta' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Dismiss Fly.io beta notice' })).not.toBeInTheDocument();
  expect(screen.getByText('Beta', { exact: true })).toBeVisible();
});
