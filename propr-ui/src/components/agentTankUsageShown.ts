import { useEffect } from 'react';

// Whether the last read showed the Usage block, so the first render of the next
// page load can hold its place (the heading and a light placeholder) instead of
// leaving a gap until the read answers. Installs with usage tracking off, and
// users who may not read it, keep seeing nothing.
export const USAGE_SHOWN_STORAGE_KEY = 'agent-tank-usage-shown';

export function loadUsageShown(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    return window.localStorage.getItem(USAGE_SHOWN_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function saveUsageShown(shown: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(USAGE_SHOWN_STORAGE_KEY, shown ? 'true' : 'false');
  } catch {
    // A missing hint only costs the placeholder on the next load.
  }
}

/** Remember, once a read has settled, whether it showed the Usage block. */
export function useRememberUsageShown(settled: boolean, shown: boolean): void {
  useEffect(() => {
    if (settled) saveUsageShown(shown);
  }, [settled, shown]);
}
