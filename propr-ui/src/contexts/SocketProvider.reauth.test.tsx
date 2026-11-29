import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SocketProvider } from './SocketProvider';
import { resetBrowserLoginNavigationForTests } from '../api/browserLoginNavigation';

type Handler = (value?: unknown) => void;
const sockets = vi.hoisted(() => [] as Array<{ handlers: Map<string, Handler>; connect: ReturnType<typeof vi.fn> }>);
const connectSocketMock = vi.hoisted(() => vi.fn(() => {
  const handlers = new Map<string, Handler>();
  const socket = {
    handlers,
    connected: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    emit: vi.fn(),
    on: vi.fn((event: string, handler: Handler) => { handlers.set(event, handler); }),
    off: vi.fn(),
  };
  sockets.push(socket);
  return socket;
}));
const handleDesktopAccessCode = vi.hoisted(() => vi.fn(async () => 'retryable'));
const navigateToUiPath = vi.hoisted(() => vi.fn());

vi.mock('../api/apiClient', () => ({
  getProprClient: () => ({ connectSocket: connectSocketMock }),
  getDesktopConnectionScope: () => null,
  getDesktopSocketConfigurationKey: () => 'browser',
  subscribeDesktopConnectionScope: () => () => undefined,
  handleDesktopAccessCode,
}));
vi.mock('../config/runtimeMode', () => ({
  isDesktopRuntime: () => false,
  currentUiPathname: () => '/',
  navigateToUiPath,
}));

describe('SocketProvider browser re-sign-in', () => {
  afterEach(() => {
    cleanup();
    sockets.splice(0);
    navigateToUiPath.mockReset();
    handleDesktopAccessCode.mockClear();
    resetBrowserLoginNavigationForTests();
  });

  it('sends the browser to the device-expired login when socket revalidation needs a new sign-in', () => {
    const refresh = vi.fn(async () => undefined);
    render(<SocketProvider onAuthenticationError={refresh}><div>app</div></SocketProvider>);
    act(() => sockets[0].handlers.get('authentication:error')?.({ code: 'GITHUB_REAUTH_REQUIRED', reason: 'device_sign_in_expired' }));
    expect(navigateToUiPath).toHaveBeenCalledWith('/login?error=device_sign_in_expired');
    expect(refresh).not.toHaveBeenCalled();
    expect(sockets[0].connect).not.toHaveBeenCalled();
  });

  it('routes a refused handshake the same way', () => {
    render(<SocketProvider><div>app</div></SocketProvider>);
    const refused = Object.assign(new Error('WebSocket authentication failed'), {
      data: { code: 'GITHUB_REAUTH_REQUIRED', reason: 'device_sign_in_expired' },
    });
    act(() => sockets[0].handlers.get('connect_error')?.(refused));
    expect(navigateToUiPath).toHaveBeenCalledWith('/login?error=device_sign_in_expired');
    expect(handleDesktopAccessCode).not.toHaveBeenCalled();
  });

  it('keeps a reason-bearing login when a plain socket re-auth follows, and sends a plain one to plain login', () => {
    render(<SocketProvider><div>app</div></SocketProvider>);
    act(() => sockets[0].handlers.get('authentication:error')?.({ code: 'GITHUB_REAUTH_REQUIRED', reason: 'device_sign_in_expired' }));
    act(() => sockets[0].handlers.get('authentication:error')?.({ code: 'GITHUB_REAUTH_REQUIRED' }));
    expect(navigateToUiPath.mock.calls).toEqual([['/login?error=device_sign_in_expired']]);

    resetBrowserLoginNavigationForTests();
    navigateToUiPath.mockReset();
    act(() => sockets[0].handlers.get('authentication:error')?.({ code: 'GITHUB_REAUTH_REQUIRED' }));
    expect(navigateToUiPath).toHaveBeenCalledWith('/login');
  });

  it('leaves other authentication errors to the session refresh', () => {
    const refresh = vi.fn(async () => undefined);
    render(<SocketProvider onAuthenticationError={refresh}><div>app</div></SocketProvider>);
    act(() => sockets[0].handlers.get('authentication:error')?.({ code: 'AUTHENTICATION_REQUIRED' }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(navigateToUiPath).not.toHaveBeenCalled();
  });
});
