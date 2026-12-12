import { useEffect, useState } from 'react';
import { getProprUpdateStatus } from '../api/proprUpdateApi';
import type { CurrentUser } from '../api/proprTypes';
import { canManageInstanceStorage } from '../pages/SettingsPage/settingsPermissions';

const RECHECK_MS = 60 * 60 * 1000;

/**
 * The newer ProPR release version when one is available, for the Settings
 * badge (#4118). Asked only for administrators; the server answers from its
 * cached release check, so this never waits on GitHub. Null otherwise.
 */
export function useProprUpdateAvailable(user: CurrentUser | null, demoMode: boolean): string | null {
  // The same administrators who see Settings → About & updates.
  const enabled = !demoMode && canManageInstanceStorage(user);
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) {
      setVersion(null);
      return;
    }
    let active = true;
    const read = () => {
      getProprUpdateStatus()
        .then(status => { if (active) setVersion(status.updateAvailable && status.latest ? status.latest.version : null); })
        .catch(() => { if (active) setVersion(null); });
    };
    read();
    const timer = setInterval(read, RECHECK_MS);
    return () => { active = false; clearInterval(timer); };
  }, [enabled]);
  return version;
}
