import { useState } from 'react';
import { AuthProvider, useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCurrentUser } from '../api/proprApi';
import LoginPage from './LoginPage';
import type { CurrentUser } from '../api/proprTypes';

vi.mock('../hooks/useDocumentTitle', () => ({
  useDocumentTitle: vi.fn(),
}));

vi.mock('../contexts/DemoModeContext', () => ({
  useDemoMode: () => ({ isDemoMode: false, isLoading: false }),
}));

vi.mock('../config/runtimeConfig', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/runtimeConfig')>();
  return {
    ...actual,
    getApiBaseUrl: vi.fn(() => 'https://t-lifecycle.propr.dev'),
    isHostedUiOrigin: vi.fn(() => true),
    pathWithActiveHostedTunnelFlow: vi.fn((path: string) => path),
  };
});

vi.mock('../api/proprApi', () => ({
  API_BASE_URL: '',
  getCurrentUser: vi.fn(),
}));

const mockGetCurrentUser = vi.mocked(getCurrentUser);

const authenticatedUser: CurrentUser = {
  id: '100',
  login: 'owner',
  username: 'owner',
  displayName: 'Owner',
  email: null,
  avatarUrl: null,
  role: 'admin',
  permissions: [],
  authorizationSource: 'local',
};

const LocationProbe = () => {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
};

const renderHostedLogin = () =>
  render(
    <MemoryRouter initialEntries={[{ pathname: '/login', state: { from: '/plans' } }]}>
      <LocationProbe />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/plans" element={<div>plans page</div>} />
      </Routes>
    </MemoryRouter>
  );

describe('LoginPage hosted OAuth lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('performs one final parent session check after observing popup close and completes on success', async () => {
    mockGetCurrentUser
      .mockRejectedValueOnce(new Error('Authentication required'))
      .mockRejectedValueOnce(new Error('Authentication required'))
      .mockResolvedValueOnce(authenticatedUser);
    const popup = { closed: false, close: vi.fn() } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValue(popup);

    renderHostedLogin();
    const loginButton = await screen.findByRole('button', { name: 'Sign in with GitHub' });
    vi.useFakeTimers();
    fireEvent.click(loginButton);

    Object.defineProperty(popup, 'closed', { value: true, configurable: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    vi.useRealTimers();

    await waitFor(() => {
      expect(screen.getByText('plans page')).toBeInTheDocument();
    });
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('location')).toHaveTextContent('/plans');
    expect(screen.queryByText(/closed before login completed/i)).not.toBeInTheDocument();
  });

  it('waits for the parent auth provider after a late tunnel cookie and enables the return page without reloading', async () => {
    mockGetCurrentUser.mockRejectedValueOnce(new Error('Authentication required'))
      .mockRejectedValueOnce(new Error('Authentication required'))
      .mockRejectedValueOnce(new Error('Authentication required'))
      .mockResolvedValue(authenticatedUser);
    const popup = { closed: false, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const Profile = () => {
      const current = useCurrentUser();
      return <button disabled={!userHasPermission(current, 'instance.manage_settings')}>{current?.username}</button>;
    };
    const Harness = () => {
      const [current, setCurrent] = useState<CurrentUser | null>(null);
      return <AuthProvider user={current} refreshUser={async () => {
        await pending;
        setCurrent({ ...authenticatedUser, permissions: ['instance.manage_settings'] });
      }}><MemoryRouter initialEntries={[{ pathname: '/login', state: { from: '/plans' } }]}>
        <Routes><Route path="/login" element={<LoginPage />} /><Route path="/plans" element={<Profile />} /></Routes>
      </MemoryRouter></AuthProvider>;
    };
    render(<Harness />);
    const button = await screen.findByRole('button', { name: 'Sign in with GitHub' });
    vi.useFakeTimers();
    fireEvent.click(button);
    popup.closed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(screen.getByRole('button', { name: 'Waiting for GitHub...' })).toBeDisabled();
    await act(async () => { release(); });
    expect(screen.getByRole('button', { name: 'owner' })).toBeEnabled();
  });

  it.each([
    { when: 'before the popup closes', immediateFailures: 1 },
    { when: 'while the cookie is propagating', immediateFailures: 2 },
  ])('rechecks the session after a slow 401 from a probe sent $when', async ({ immediateFailures }) => {
    let rejectOld!: (reason: Error) => void;
    const slowProbe = new Promise<CurrentUser>((_, reject) => { rejectOld = reject; });
    for (let i = 0; i < immediateFailures; i++) mockGetCurrentUser.mockRejectedValueOnce(new Error('Authentication required'));
    mockGetCurrentUser.mockReturnValueOnce(slowProbe).mockResolvedValue(authenticatedUser);
    const popup = { closed: false, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    renderHostedLogin();
    const button = await screen.findByRole('button', { name: 'Sign in with GitHub' });
    vi.useFakeTimers();
    fireEvent.click(button);
    popup.closed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(immediateFailures + 1);
    await act(async () => {
      rejectOld(new Error('Authentication required'));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(immediateFailures + 2);
    expect(screen.getByTestId('location')).toHaveTextContent('/plans');
    expect(screen.queryByText(/closed before login completed/i)).not.toBeInTheDocument();
  });

  it('times out by closing the popup, clearing timers, restoring the button, and ignoring late auth', async () => {
    let resolvePendingUser: (user: CurrentUser) => void = () => {};
    const pendingUser = new Promise<CurrentUser>((resolve) => {
      resolvePendingUser = resolve;
    });
    mockGetCurrentUser
      .mockRejectedValueOnce(new Error('Authentication required'))
      .mockImplementation(() => pendingUser);
    const popup = { closed: false, close: vi.fn(function close(this: { closed: boolean }) { this.closed = true; }) } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValue(popup);

    renderHostedLogin();
    const loginButton = await screen.findByRole('button', { name: 'Sign in with GitHub' });
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');

    fireEvent.click(loginButton);
    expect(screen.getByRole('button', { name: 'Waiting for GitHub...' })).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1_000);
    });

    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('GitHub sign-in timed out. Try again and finish the popup sign-in.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).not.toBeDisabled();

    await act(async () => {
      resolvePendingUser(authenticatedUser);
      await pendingUser;
    });

    expect(screen.getByTestId('location')).toHaveTextContent('/login');
    expect(screen.queryByText('plans page')).not.toBeInTheDocument();
  });
});
