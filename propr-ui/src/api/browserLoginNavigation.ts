import { pathWithActiveHostedTunnelFlow } from '../config/runtimeConfig';
import { currentUiPathname, navigateToUiPath } from '../config/runtimeMode';
import { browserLoginPathFor } from '../desktop/types';

const PLAIN_LOGIN_PATH = '/login';

// Set once this document has been sent to a login page that explains why. The
// HTTP 401s, the socket and other tabs race to decide where the browser goes,
// and a plain `/login` arriving later must not replace that explanation.
let reasonLoginRequested = false;

const currentLoginError = (): string | null => new URLSearchParams(window.location.search).get('error');

/**
 * Send the browser to the login page after a 401 or a socket authentication
 * error. A reason-bearing target (e.g. `/login?error=device_sign_in_expired`)
 * wins over a plain one, and a bare login page that is already showing is
 * upgraded when a reason arrives. Returns whether a navigation was started.
 */
export const navigateToBrowserLogin = (code: unknown, reason: unknown): boolean => {
  const target = browserLoginPathFor(code, reason);
  const carriesReason = target !== PLAIN_LOGIN_PATH;
  if (currentUiPathname() === PLAIN_LOGIN_PATH) {
    // Already signing in: only explain a bare login page, never replace an error.
    if (!carriesReason || currentLoginError() !== null) return false;
  } else if (!carriesReason && reasonLoginRequested) {
    return false;
  }
  if (carriesReason) reasonLoginRequested = true;
  // Preserve only the validated active flow so login/OAuth cannot be driven by
  // arbitrary raw URL input or copied sessionStorage.
  navigateToUiPath(pathWithActiveHostedTunnelFlow(target));
  return true;
};

/** Test hook: forget an earlier reason-bearing navigation. */
export const resetBrowserLoginNavigationForTests = (): void => {
  reasonLoginRequested = false;
};
