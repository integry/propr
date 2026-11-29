import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApiResponse } from './apiClient';
import { resetBrowserLoginNavigationForTests } from './browserLoginNavigation';
import { currentUiPathname, navigateToUiPath } from '../config/runtimeMode';

vi.mock('../config/runtimeMode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/runtimeMode')>(),
  currentUiPathname: vi.fn(() => '/'),
  isDesktopRuntime: () => false,
  navigateToUiPath: vi.fn(),
}));

const deviceExpired = {
  code: 'GITHUB_REAUTH_REQUIRED',
  reason: 'device_sign_in_expired',
  message: 'Your GitHub sign-in expired. Sign in again with a new code.',
};

const unauthorized = (body: Record<string, unknown>) => new Response(JSON.stringify(body), {
  status: 401,
  headers: { 'Content-Type': 'application/json' },
});

describe('an expired device sign-in', () => {
  afterEach(() => {
    vi.mocked(navigateToUiPath).mockReset();
    vi.mocked(currentUiPathname).mockReset().mockReturnValue('/');
    resetBrowserLoginNavigationForTests();
    window.history.replaceState(null, '', '/');
  });

  it('sends the browser to the login page with the device-expired message', async () => {
    await expect(handleApiResponse(unauthorized({
      code: 'GITHUB_REAUTH_REQUIRED',
      reason: 'device_sign_in_expired',
      message: 'Your GitHub sign-in expired. Sign in again with a new code.',
    }))).rejects.toThrow('Authentication required');
    expect(navigateToUiPath).toHaveBeenCalledWith('/login?error=device_sign_in_expired');
  });

  it('keeps the plain login redirect for other expired sessions', async () => {
    await expect(handleApiResponse(unauthorized({ code: 'GITHUB_REAUTH_REQUIRED' }))).rejects.toThrow('Authentication required');
    await expect(handleApiResponse(unauthorized({ error: 'Unauthorized', reason: 'device_sign_in_expired' }))).rejects.toThrow('Authentication required');
    expect(vi.mocked(navigateToUiPath).mock.calls).toEqual([['/login'], ['/login']]);
  });

  it('a later plain 401 does not overwrite a reason-bearing login navigation', async () => {
    await expect(handleApiResponse(unauthorized(deviceExpired))).rejects.toThrow('Authentication required');
    // A parallel request answered after the session was already gone.
    await expect(handleApiResponse(unauthorized({ error: 'Unauthorized' }))).rejects.toThrow('Authentication required');
    expect(vi.mocked(navigateToUiPath).mock.calls).toEqual([['/login?error=device_sign_in_expired']]);
  });

  it('a reason arriving after a plain login navigation replaces it', async () => {
    await expect(handleApiResponse(unauthorized({ error: 'Unauthorized' }))).rejects.toThrow('Authentication required');
    await expect(handleApiResponse(unauthorized(deviceExpired))).rejects.toThrow('Authentication required');
    expect(vi.mocked(navigateToUiPath).mock.calls).toEqual([['/login'], ['/login?error=device_sign_in_expired']]);
  });

  it('a bare login page shows the message when a reason arrives, but an error already shown stays', async () => {
    vi.mocked(currentUiPathname).mockReturnValue('/login');
    window.history.replaceState(null, '', '/login');
    await expect(handleApiResponse(unauthorized({ error: 'Unauthorized' }))).rejects.toThrow('Authentication required');
    expect(navigateToUiPath).not.toHaveBeenCalled();
    await expect(handleApiResponse(unauthorized(deviceExpired))).rejects.toThrow('Authentication required');
    expect(vi.mocked(navigateToUiPath).mock.calls).toEqual([['/login?error=device_sign_in_expired']]);

    vi.mocked(navigateToUiPath).mockReset();
    resetBrowserLoginNavigationForTests();
    window.history.replaceState(null, '', '/login?error=device_sign_in_expired');
    await expect(handleApiResponse(unauthorized(deviceExpired))).rejects.toThrow('Authentication required');
    window.history.replaceState(null, '', '/login?error=not_authorized');
    await expect(handleApiResponse(unauthorized(deviceExpired))).rejects.toThrow('Authentication required');
    expect(navigateToUiPath).not.toHaveBeenCalled();
  });
});
