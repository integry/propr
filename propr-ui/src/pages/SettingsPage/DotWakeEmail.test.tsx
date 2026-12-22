import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentUser } from '../../api/proprTypes';
import { AuthProvider } from '../../contexts/AuthContext';
import { DemoModeContext } from '../../contexts/DemoModeContext';
import { getDotWakeEmail, putDotWakeEmail } from '../../api/dotWakeEmailApi';
import { DotWakeEmail } from './DotWakeEmail';

vi.mock('../../api/dotWakeEmailApi', () => ({ getDotWakeEmail: vi.fn(), putDotWakeEmail: vi.fn() }));

const manager: CurrentUser = {
  id: '8', login: 'operator', username: 'operator', displayName: 'Operator', email: null, avatarUrl: null,
  role: 'member', authorizationSource: 'implicit', permissions: ['instance.manage_agents'],
};
const settings = { enabled: false, recipient: '', sender: 'relay@example.test', relayConfigured: true };

function view(user: CurrentUser | null = manager, isDemoMode = false) {
  return <StrictMode><AuthProvider user={user}><DemoModeContext.Provider value={{ isDemoMode, isLoading: false }}>
    <DotWakeEmail />
  </DemoModeContext.Provider></AuthProvider></StrictMode>;
}

function open() {
  const details = screen.getByText('Email wake-up', { exact: false }).closest('details')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
}

describe('DotWakeEmail', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getDotWakeEmail).mockResolvedValue(settings);
    vi.mocked(putDotWakeEmail).mockResolvedValue();
  });

  it('does not render or load configuration for viewers or demo users', () => {
    const { rerender } = render(view(null));
    expect(screen.queryByText('Email wake-up', { exact: false })).not.toBeInTheDocument();
    rerender(view(manager, true));
    expect(screen.queryByText('Email wake-up', { exact: false })).not.toBeInTheDocument();
    expect(getDotWakeEmail).not.toHaveBeenCalled();
  });

  it('loads only on demand and saves only enabled and recipient', async () => {
    render(view());
    expect(getDotWakeEmail).not.toHaveBeenCalled();
    open();
    const address = await screen.findByRole('textbox', { name: 'Dot email address' });
    expect(screen.getByText('relay@example.test')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Email wake-up setup guide' })).toHaveAttribute('href', expect.stringContaining('#email-wake'));
    expect(screen.getByText('authenticated_sender_address')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /send/i })).not.toBeInTheDocument();
    fireEvent.change(address, { target: { value: 'dot@example.test' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable email wake-up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save email settings' }));
    await waitFor(() => expect(putDotWakeEmail).toHaveBeenCalledWith(
      { enabled: true, recipient: 'dot@example.test' }, expect.any(AbortSignal),
    ));
    expect(await screen.findByText('Email wake-up settings saved.')).toBeInTheDocument();
  });

  it('cannot enable before configuring a server relay', async () => {
    vi.mocked(getDotWakeEmail).mockResolvedValue({ ...settings, sender: null, relayConfigured: false });
    render(view());
    open();
    expect(await screen.findByRole('checkbox', { name: 'Enable email wake-up' })).toBeDisabled();
    expect(screen.getByText('No SMTP sender configured on the server.')).toBeInTheDocument();
  });
  it('lets an admin configure separate connections even when both display names match', async () => {
    const a = { connectionId: 'connection-one', generation: 'generation-a', label: 'My Dot', enabled: false, recipient: '' };
    const b = { ...a, connectionId: 'connection-two', generation: 'generation-b' };
    vi.mocked(getDotWakeEmail).mockResolvedValue({ ...settings, workers: [a, b] });
    render(view()); open();
    const row = within(await screen.findByRole('form', { name: 'Wake settings for connection connection-two' }));
    fireEvent.change(row.getByLabelText('Wake email address'), { target: { value: 'two@dotmail.com' } });
    fireEvent.click(row.getByLabelText('Enable wake for this Dot')); fireEvent.click(row.getByText('Save connection'));
    expect(await row.findByRole('status')).toHaveTextContent('Connection saved.');
    expect(putDotWakeEmail).toHaveBeenCalledWith({ ...b, enabled: true, recipient: 'two@dotmail.com' }, expect.any(AbortSignal));
    expect(screen.getByLabelText('Enable email wake-up')).toBeDisabled();
    expect(within(screen.getByRole('form', { name: 'Wake settings for connection connection-one' })).getByLabelText('Wake email address')).toHaveValue('');
  });

});
