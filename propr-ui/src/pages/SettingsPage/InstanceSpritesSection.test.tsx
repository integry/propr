import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AuthProvider } from '../../contexts/AuthContext';
import type { CurrentUser } from '../../api/proprTypes';
import InstanceSpritesSection from './InstanceSpritesSection';
import * as api from '../../api/instanceSpritesApi';
import { agentRuntimeSections } from './settingsDataSections';

vi.mock('../../api/instanceSpritesApi', () => ({ getInstanceSprites: vi.fn(), saveSpriteToken: vi.fn(), removeInstanceSprites: vi.fn(), updateSpriteVersion: vi.fn(), updateSpriteCapacity: vi.fn() }));

const PREFIX = 'propr-a21b1d274add47ba-';
const admin = { id: 'admin', username: 'admin', role: 'admin', permissions: ['instance.manage_runtime'] } as CurrentUser;
const listed: api.InstanceSprites = {
  configured: true, prefix: PREFIX, count: 2, busy: 0,
  sprites: [
    { name: `${PREFIX}aaa`, status: 'cold', createdAt: '2026-11-27T22:56:00.000Z' },
    { name: `${PREFIX}bbb`, status: 'warm', createdAt: null },
  ],
};
const view = (user = admin) => <AuthProvider user={user}><InstanceSpritesSection /></AuthProvider>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getInstanceSprites).mockResolvedValue(listed);
});
afterEach(cleanup);

describe('agent runtime Sprites cleanup', () => {
  it('saves a replacement from the settings form, clears the input, and reports the verified organization and slots', async () => {
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ ...listed, tokenSource: 'settings' });
    vi.mocked(api.saveSpriteToken).mockResolvedValue({ source: 'settings', organization: 'test-org', free: 2 });
    render(view());
    const field = await screen.findByLabelText('Sprites access token');
    fireEvent.change(field, { target: { value: 'synthetic-only' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Replace token' }));
    expect(await screen.findByText(/test-org · 2 free Sprite slots/)).toBeInTheDocument();
    expect(api.saveSpriteToken).toHaveBeenCalledWith('synthetic-only');
    expect(field).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Clear saved token' }));
    await waitFor(() => expect(api.saveSpriteToken).toHaveBeenCalledWith(null));
  });

  it('verifies a changed environment fallback without asking for the token again', async () => {
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ configured: false, tokenSource: 'none', fallbackChanged: 'changed', prefix: null, count: 0, busy: 0, sprites: [] });
    vi.mocked(api.saveSpriteToken).mockResolvedValue({ source: 'environment', organization: 'test-org' });
    render(view());
    const verify = await screen.findByRole('button', { name: 'Verify environment token' });
    expect(screen.getByRole('alert')).toHaveTextContent(/environment token changed/i);
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ ...listed, tokenSource: 'environment' });
    fireEvent.click(verify);
    expect(await screen.findByText(/Environment token verified for new runs and logins/)).toBeInTheDocument();
    expect(api.saveSpriteToken).toHaveBeenCalledWith(null);
  });

  it('still offers clear or replace when the provider refuses to list Sprites', async () => {
    vi.mocked(api.getInstanceSprites).mockRejectedValue(new Error('Could not list Sprites with the configured Sprites token'));
    vi.mocked(api.saveSpriteToken).mockResolvedValue({ source: 'environment' });
    render(view());
    const clear = await screen.findByRole('button', { name: 'Clear saved token' });
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ ...listed, tokenSource: 'environment' });
    fireEvent.click(clear);
    expect(await screen.findByText('Saved token cleared.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(api.saveSpriteToken).toHaveBeenCalledWith(null);
  });

  it('is listed under Maintenance for administrators who manage the runtime only', () => {
    expect(agentRuntimeSections(admin).map(section => [section.id, section.category])).toEqual([['agent-runtime', 'maintenance']]);
    expect(agentRuntimeSections({ ...admin, role: 'member' })).toEqual([]);
    expect(agentRuntimeSections({ ...admin, permissions: ['instance.manage_settings'] })).toEqual([]);
  });

  it('hides itself from members without calling the API', () => {
    render(view({ ...admin, role: 'member' }));
    expect(screen.queryByText('Agent runtime')).not.toBeInTheDocument();
    expect(api.getInstanceSprites).not.toHaveBeenCalled();
  });

  it('offers admin token entry and keeps the optional environment setup guidance', async () => {
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ configured: false, prefix: null, count: 0, busy: 0, sprites: [] });
    render(view());
    expect(await screen.findByText(/Fly can list a new secret before the app container receives it/)).toHaveTextContent('propr deploy fly');
    expect(screen.getByText(/On other hosts/)).toHaveTextContent('app and worker environment');
    expect(screen.getByRole('link', { name: 'Fly runtime token setup' })).toHaveAttribute('href', expect.stringContaining('#add-secrets-after-deployment'));
    expect(screen.getByRole('button', { name: 'Connect token' })).toBeDisabled();
  });

  it('lists the instance Sprites and confirms with the count before removing them', async () => {
    vi.mocked(api.removeInstanceSprites).mockResolvedValue({ deleted: 2, failed: [] });
    render(view());
    expect(await screen.findByText(`${PREFIX}aaa`)).toBeInTheDocument();
    expect(screen.getByTestId('instance-sprites-prefix')).toHaveTextContent(PREFIX);
    fireEvent.click(screen.getByRole('button', { name: 'Remove all Sprites of this instance' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove 2 Sprites?' });
    expect(api.removeInstanceSprites).not.toHaveBeenCalled();
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ ...listed, count: 0, sprites: [] });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove 2 Sprites' }));
    await waitFor(() => expect(api.removeInstanceSprites).toHaveBeenCalledWith(2));
    expect(await screen.findByText('Removed 2 Sprites.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove all Sprites of this instance' })).not.toBeInTheDocument();
  });

  it('cancelling the confirmation removes nothing', async () => {
    render(view());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove all Sprites of this instance' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.removeInstanceSprites).not.toHaveBeenCalled();
  });

  it('blocks removal while an agent run uses a Sprite', async () => {
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ ...listed, busy: 1 });
    render(view());
    expect(await screen.findByText(/An agent run is using a Sprite/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove all Sprites of this instance' })).toBeDisabled();
  });

  it('shows the error and the refreshed list when removal fails', async () => {
    vi.mocked(api.removeInstanceSprites).mockRejectedValue(new Error('This instance now has 3 Sprites; confirm again'));
    render(view());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove all Sprites of this instance' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove 2 Sprites' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('confirm again');
    await waitFor(() => expect(api.getInstanceSprites).toHaveBeenCalledTimes(2));
  });

  it('offers the two Sprites versions as radio buttons that say when to pick each, and saves a change', async () => {
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ ...listed, version: 1 });
    vi.mocked(api.updateSpriteVersion).mockResolvedValue({ version: 2 });
    render(view());
    const group = await screen.findByRole('group', { name: 'Sprites version' });
    expect(group).toHaveAccessibleDescription(/Pick the same version here/);
    const v1 = within(group).getByRole('radio', { name: /Sprites 1/ });
    const v2 = within(group).getByRole('radio', { name: /Sprites 2/ });
    expect(v1).toBeChecked();
    expect(within(group).getByText('in use').closest('label')).toBe(v1.closest('label'));
    expect(within(group).getByText(/still creates new Sprites on Sprites 1/)).toBeInTheDocument();
    expect(within(group).getByText(/creates new Sprites on Sprites 2/)).toBeInTheDocument();
    const save = within(group).getByRole('button', { name: 'Save version' });
    expect(save).toBeDisabled();
    fireEvent.click(v2);
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(api.updateSpriteVersion).toHaveBeenCalledWith(2));
    expect(await screen.findByText('Sprites 2 saved for new runs and logins.')).toBeInTheDocument();
  });

  it('explains when no Sprites token is configured', async () => {
    vi.mocked(api.getInstanceSprites).mockResolvedValue({ configured: false, prefix: null, count: 0, busy: 0, sprites: [] });
    render(view());
    expect(await screen.findByText(/No Sprites token is set on this instance/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove all Sprites of this instance' })).not.toBeInTheDocument();
  });
});
