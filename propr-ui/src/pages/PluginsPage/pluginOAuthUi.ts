import type { PluginView } from '../../api/pluginsApi';

export type PluginOAuthAttempt = {
  name: string;
  installedAt: number;
  reconnect: boolean;
  fallbackUrl: string | null;
  checked: 'unchecked' | 'checked' | 'unavailable';
};

/** The callback did not identify which server finished. Treat it only as a hint to read saved connection state. */
export function afterOAuthRefresh(attempt: PluginOAuthAttempt, view: PluginView): PluginOAuthAttempt | null {
  if (attempt.installedAt !== view.installation?.installedAt) return null;
  const connection = view.connections.find(item => item.name === attempt.name);
  if (!connection || (!attempt.reconnect && connection.state === 'connected')) return null;
  return attempt.checked === 'checked' ? attempt : { ...attempt, checked: 'checked' };
}

export function safeAuthorizationUrl(href: string): string {
  let url: URL | undefined;
  try { url = new URL(href); } catch { /* Reject non-absolute URLs below. */ }
  if (url?.protocol !== 'https:' || url.username || url.password) {
    throw new Error('The provider did not supply a safe HTTPS sign-in link.');
  }
  return url.href;
}

export function closeOAuthTab(tab: Window | null): void {
  try { tab?.close(); } catch { /* The tab may already be gone. */ }
}

/** Open before awaiting the API, but don't claim a tab exists when the browser blocks or closes it. */
export function openOAuthTab(): Window | null {
  let tab: Window | null = null;
  try {
    tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    return tab;
  } catch {
    closeOAuthTab(tab);
    return null;
  }
}

export function navigateOAuthTab(tab: Window | null, href: string): boolean {
  try {
    if (!tab || tab.closed) return false;
    tab.location.href = href;
    return true;
  } catch {
    closeOAuthTab(tab);
    return false;
  }
}
