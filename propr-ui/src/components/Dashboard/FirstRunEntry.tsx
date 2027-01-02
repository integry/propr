import { lazy, Suspense, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { API_BASE_URL, getDesktopConnectionScope, getDesktopSocketConfigurationKey, subscribeDesktopConnectionScope } from '../../api/apiClient';
import { useCurrentUser, userHasPermission } from '../../contexts/AuthContext';
import { useDemoMode } from '../../contexts/DemoModeContext';
import { useSystemReadiness, type SystemReadinessState } from '../../hooks/useSystemReadiness';
import { hasConfiguredModel } from './firstRunModel';
import { isDesktopRuntime } from '../../config/runtimeMode';

const FirstRun = lazy(() => import('./FirstRun'));
type DashboardView = (state: SystemReadinessState, resume?: () => void) => ReactNode;

export function FirstRunEntry({ dashboard }: { dashboard: DashboardView }) {
  const scope = useSyncExternalStore(subscribeDesktopConnectionScope, getDesktopSocketConfigurationKey, getDesktopSocketConfigurationKey);
  const user = useCurrentUser();
  // Reset even an in-flight check on a profile, transport or identity switch.
  return <ScopedEntry key={JSON.stringify([scope, user?.id])} dashboard={dashboard} />;
}

function useEligibleHome() {
  const user = useCurrentUser();
  const demo = useDemoMode();
  const location = useLocation();
  return !!user && user.authorizationSource !== 'demo' && !demo.isDemoMode && !demo.isLoading
    && userHasPermission(user, 'instance.manage_agents') && userHasPermission(user, 'instance.manage_settings')
    && !location.search && !location.hash && (!isDesktopRuntime() || !!getDesktopConnectionScope());
}

function ScopedEntry({ dashboard }: { dashboard: DashboardView }) {
  const user = useCurrentUser();
  const eligible = useEligibleHome();
  const [revision, setRevision] = useState(0);
  const state = useSystemReadiness(revision);
  const storageKey = 'propr:first-run:' + JSON.stringify([API_BASE_URL, getDesktopConnectionScope()?.profileId, user?.id]);
  const [view, setView] = useState<'auto' | 'setup' | 'dashboard'>(() => {
    try {
      const value = sessionStorage.getItem(storageKey);
      return value === 'dashboard' || value === 'setup' ? value : 'auto';
    } catch { return 'auto'; }
  });
  const switchView = (next: 'setup' | 'dashboard') => {
    if (next === 'dashboard' || view === 'dashboard') setRevision(value => value + 1);
    setView(next);
    try { sessionStorage.setItem(storageKey, next); } catch { /* Still usable without storage. */ }
  };
  if (!eligible) return dashboard(state);
  if (state.isLoading) return <p role="status" className="p-6 text-sm text-slate-600">Opening workspace…</p>;
  // Unknown is not empty. A populated instance never loses its dashboard to this flow.
  if (state.error || !state.catalog || state.hasTasks) return dashboard(state);
  const incomplete = !state.hasRepos || !state.catalog.agents.some(hasConfiguredModel);
  if (view === 'setup' || (incomplete && view !== 'dashboard')) {
    return <Suspense fallback={<p role="status" className="p-6">Opening setup…</p>}>
      <FirstRun initial={state.catalog} onStart={() => switchView('setup')} onExit={() => switchView('dashboard')} />
    </Suspense>;
  }
  return dashboard(state, !state.hasTasks ? () => switchView('setup') : undefined);
}
