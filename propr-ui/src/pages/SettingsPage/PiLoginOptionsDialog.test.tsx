import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../api/proprApi';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions';
import PiLoginOptionsDialog from './PiLoginOptionsDialog';
import { PI_BUILT_IN_LOGIN_PROVIDERS, PI_LOGIN_CATALOG_VERSION } from './piBuiltInLoginProviders';

vi.mock('../../api/agentCredentialApi', () => ({
  getAgentCredentials: vi.fn().mockResolvedValue({ piProviders: ['local-extension'] }),
}));

const agent: AgentConfig = {
  id: 'pi-provider-test', type: 'pi', alias: 'pi', enabled: true,
  dockerImage: AGENT_DEFAULTS.pi.dockerImage, configPath: '~/.pi/agent',
  supportedModels: ['pi-anthropic/claude-opus-5-5'], defaultModel: 'pi-anthropic/claude-opus-5-5',
};

describe('Pi built-in login catalog', () => {
  it('covers the shipped version, deduplicates common providers, and retains extension providers', async () => {
    expect(AGENT_DEFAULTS.pi.defaultCliVersion).toBe(PI_LOGIN_CATALOG_VERSION);
    render(<PiLoginOptionsDialog agent={agent} onStart={vi.fn()} onClose={vi.fn()} />);
    const common = await screen.findByRole('option', { name: /local.extension · Logged in/i });
    expect(common).toHaveValue('local-extension');
    expect(screen.getAllByRole('option')[0]).toHaveValue('anthropic');
    const more = screen.getByRole('group', { name: 'More built-in providers' });
    expect(within(more).getByRole('option', { name: 'Fireworks' })).toHaveValue('fireworks');
    expect(screen.getByRole('option', { name: 'GitHub Copilot' })).toBeVisible();
    const ids = screen.getAllByRole('option').map(option => (option as HTMLOptionElement).value);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(PI_BUILT_IN_LOGIN_PROVIDERS.map(([id]) => id)));
  });

  it('uses the verified API-key and account-only methods without starting extra sessions', () => {
    const start = vi.fn();
    render(<PiLoginOptionsDialog agent={agent} onStart={start} onClose={vi.fn()} />);
    const provider = screen.getByRole('combobox', { name: 'Provider' });
    fireEvent.change(provider, { target: { value: 'fireworks' } });
    expect(screen.getByRole('button', { name: /Sign in with an account/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));
    expect(start).toHaveBeenLastCalledWith({ provider: 'fireworks', apiKey: true });
    fireEvent.change(provider, { target: { value: 'google-ai-ultra' } });
    expect(screen.getByRole('button', { name: /Save an API key/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Sign in with an account/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));
    expect(start).toHaveBeenLastCalledWith({ provider: 'google-ai-ultra' });
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('does not present a different CLI release’s list as verified and keeps manual entry', () => {
    const start = vi.fn();
    render(<PiLoginOptionsDialog agent={{ ...agent, cliVersionType: 'specific', cliVersion: '1.7.0' }} onStart={start} onClose={vi.fn()} />);
    expect(screen.queryByRole('group', { name: 'More built-in providers' })).not.toBeInTheDocument();
    expect(screen.getByText(/full catalog is verified for Pi/)).toBeVisible();
    fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), { target: { value: '__other__' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Pi provider id' }), { target: { value: '--invalid' } });
    expect(screen.getByRole('button', { name: 'Start login' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Pi provider id' }), { target: { value: 'custom-fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));
    expect(start).toHaveBeenCalledWith({ provider: 'custom-fixture' });
  });
});
