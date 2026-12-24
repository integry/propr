import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentUser } from '../../api/proprTypes';
import { AuthProvider } from '../../contexts/AuthContext';
import { DemoModeContext } from '../../contexts/DemoModeContext';
import { getDotWakeEmail, putDotWakeEmail } from '../../api/dotWakeEmailApi';
import { DotWakeEmail } from './DotWakeEmail';
import { formatDateTime, formatRelativeTime, toDateTimeAttribute } from '../../utils/dateFormat';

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

function open(title = 'Email wake-up') {
  const details = screen.getByText(title, { exact: false }).closest('details')!;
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
    fireEvent.click(screen.getByText('Sender requirements'));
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
    render(view()); open('Connected Dots'); open();
    const row = within(await screen.findByRole('form', { name: 'Wake settings for connection connection-two' }));
    fireEvent.click(row.getByText('Wake email (optional)'));
    fireEvent.change(row.getByLabelText('Wake email address'), { target: { value: 'two@dotmail.com' } });
    fireEvent.click(row.getByLabelText('Enable wake for this Dot')); fireEvent.click(row.getByText('Save connection'));
    expect(await row.findByRole('status')).toHaveTextContent('Connection saved.');
    expect(putDotWakeEmail).toHaveBeenCalledWith({ ...b, enabled: true, recipient: 'two@dotmail.com' }, expect.any(AbortSignal));
    expect(screen.getByLabelText('Enable email wake-up')).toBeDisabled();
    expect(within(screen.getByRole('form', { name: 'Wake settings for connection connection-one' })).getByLabelText('Wake email address')).toHaveValue('');
  });


  it('lets the operator identify Dots by name and code without setting up email', async () => {
    const worker = { connectionId: '01234567-full-id', generation: 'gen-a', label: '', enabled: false, recipient: '', lastCheckedAt: '2026-12-20T14:00:00Z' };
    vi.mocked(getDotWakeEmail).mockResolvedValue({ ...settings, relayConfigured: false, workers: [worker] });
    render(view()); open('Connected Dots');
    const card = within(await screen.findByRole('form', { name: /Wake settings for connection/ }));
    expect(card.getByText('01234567')).toBeVisible();
    expect(card.getByText('Unnamed Dot')).toBeVisible();
    expect(card.getByText('Last checked for work:')).toBeVisible();
    const time = card.getByText(formatRelativeTime(worker.lastCheckedAt));
    expect(time).toHaveAttribute('dateTime', toDateTimeAttribute(worker.lastCheckedAt));
    expect(time).toHaveAttribute('title', formatDateTime(worker.lastCheckedAt));
    expect(screen.getByText('get_dot_worker_instructions')).toBeVisible();
    expect(screen.queryByRole('form', { name: 'Email wake-up preferences' })).toBeNull();
    fireEvent.change(card.getByLabelText('Display name'), { target: { value: 'Design Dot' } });
    fireEvent.click(card.getByText('Save connection'));
    expect(await card.findByRole('status')).toHaveTextContent('Connection saved.');
    expect(putDotWakeEmail).toHaveBeenCalledWith({ connectionId: worker.connectionId, generation: 'gen-a', label: 'Design Dot', enabled: false, recipient: '' }, expect.any(AbortSignal));
  });

  it('shows missing or invalid work checks as unknown, never as an online indicator or bogus date', async () => {
    const worker = { connectionId: '01234567-full-id', generation: 'gen-a', label: 'Never polled', enabled: false, recipient: '', lastCheckedAt: null };
    vi.mocked(getDotWakeEmail).mockResolvedValue({ ...settings, workers: [worker,
      { ...worker, connectionId: 'abcdef00-full-id', label: 'Invalid timestamp', lastCheckedAt: 'not-a-date' }] });
    render(view()); open('Connected Dots');
    expect(await screen.findAllByText('Last work check unknown')).toHaveLength(2);
    expect(screen.queryByText('Invalid Date')).toBeNull();
  });

  it('preserves disconnected pins until explicitly removed, even with no active Dots', async () => {
    const orphan = { connectionId: 'abcd1234', generation: 'old' };
    vi.mocked(getDotWakeEmail).mockResolvedValue({ ...settings, workers: [], repositories: ['test/repo'], repoRouting: { 'test/repo': [orphan] } });
    render(view()); open('Connected Dots');
    const pin = await screen.findByRole('checkbox', { name: /Unavailable connection/ });
    expect(pin).toBeChecked();
    expect(screen.getByText(/Only this Dot can claim/)).toBeVisible();
    fireEvent.click(pin);
    expect(screen.getByText('All eligible Dots take turns.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Save routing' }));
    expect(await screen.findByText('Routing saved.')).toBeVisible();
    expect(putDotWakeEmail).toHaveBeenCalledWith({ repository: 'test/repo', connections: [], expectedConnections: [orphan] }, expect.any(AbortSignal));
  });

  it('reports a rejected routing change without replacing the saved rule', async () => {
    const worker = { connectionId: '01234567', generation: 'gen', label: 'Build', enabled: false, recipient: '' };
    vi.mocked(getDotWakeEmail).mockResolvedValue({ ...settings, workers: [worker], repositories: ['a/b'], repoRouting: {} });
    vi.mocked(putDotWakeEmail).mockRejectedValue(new Error('stale'));
    render(view()); open('Connected Dots');
    fireEvent.click(await screen.findByRole('checkbox', { name: /Build 01234567/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save routing' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Routing wasn’t saved');
    expect(screen.getByRole('button', { name: 'Save routing' })).toBeEnabled();
    expect(screen.getByRole('combobox', { name: 'Repository' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByRole('combobox', { name: 'Repository' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: /Build 01234567/ })).not.toBeChecked();
  });
});
