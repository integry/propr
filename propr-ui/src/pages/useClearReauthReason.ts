import { useEffect } from 'react';
import { clearRememberedReauthReason } from '../api/deviceSignInApi';

/** Login error codes the API remembers per browser after clearing a session (#3867). */
const REMEMBERED_REAUTH_REASONS = new Set(['device_sign_in_expired']);

/**
 * Once the login page shows a remembered re-sign-in reason, ask the API to
 * forget it so a later sign-out or visit shows the plain login page.
 */
export const useClearReauthReason = (errorCode: string | null, desktop: boolean): void => {
  const shown = !desktop && errorCode !== null && REMEMBERED_REAUTH_REASONS.has(errorCode);
  useEffect(() => {
    if (shown) void clearRememberedReauthReason();
  }, [shown]);
};
