import NewTaskPage from './pages/NewTaskPage';
import { DesktopNativeNavigationObserver } from './desktop/DesktopNativeNavigationObserver'
import React, { Suspense, useEffect, useState } from 'react'
import { BrowserRouter, HashRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom'
import Layout from './components/Layout'
import { NotFound } from './components/NotFound'
import { useDocumentTitle } from './hooks/useDocumentTitle'
import { ToastProvider } from './components/ui/Toast'
import { SocketBootstrap } from './contexts/SocketBootstrap'
import { SocketProvider } from './contexts/SocketProvider'
import { useDemoMode } from './contexts/DemoModeContext'
import { DemoModeProvider } from './contexts/DemoModeProvider'
import DemoModeBanner from './components/DemoModeBanner'
import './App.css'
import { checkProprApiCompatibility, ProprCompatibilityCheckError } from './api/compatibility'
import { logout } from './api/proprApi'
import {
  hostedUiConnectionIssue,
  getRuntimeApiBaseUrlState,
  isHostedOAuthCompletionRoute,
  isHostedUiOrigin,
  pathWithActiveHostedTunnelFlow,
} from './config/runtimeConfig'
import { AuthProvider, useCurrentUser, userHasPermission } from './contexts/AuthContext'
import type { InstancePermission } from './api/proprTypes'
import RouteChunkErrorBoundary from './components/RouteChunkErrorBoundary'
import { LegacyAgentsRedirect } from './components/LegacyAgentsRedirect'
import { ConnectAccountProvider } from './contexts/ConnectAccountContext'
import { BrowserPushProvider } from './hooks/useBrowserPush'
import { NotificationCenterProvider } from './contexts/NotificationCenterContext'
import { SystemStatusProvider } from './contexts/SystemStatusContext'
import { currentUiPathname, isDesktopRuntime, publicAssetUrl } from './config/runtimeMode'
import { DesktopPresentationBoundary } from './desktop/DesktopPresentationBoundary'
import { AppViewport } from './components/AppViewport'
import { appViewportHeight } from './components/appViewportHeight'
import { useCurrentUserBootstrap } from './hooks/useCurrentUserBootstrap'
import { DesktopTaskNotificationAdapter } from './desktop/DesktopTaskNotificationAdapter'
import {
  AccessManagementPage,
  AgentsPage,
  AiAgentsPage,
  AnalyticsPage,
  Dashboard,
  DesktopPairingPage,
  GoalsPage,
  InboxPage,
  LlmLogsPage,
  LoginPage,
  McpLogsPage,
  PlansPage,
  PlanStudioPage,
  RepositoriesPage,
  RevertPage,
  SettingsPage,
  SummaryBrowserPage,
  TasksPage,
  preloadInitialRouteChunk,
} from './routeChunks'

const Router = isDesktopRuntime() ? HashRouter : BrowserRouter;

type CompatibilityState = { status: 'checking' } | { status: 'ready' } | { status: 'blocked'; title: string; message: string };

const LoadingSpinner: React.FC = () => (
  <div className={`flex ${appViewportHeight()} w-full items-center justify-center bg-gray-50`}>
    <div className="h-12 w-12 animate-spin rounded-full border-4 border-gray-200 border-t-blue-600" />
  </div>
);

const GitHubRenewalNotice: React.FC<{
  retry: () => Promise<void>;
  retrying: boolean;
}> = ({ retry, retrying }) => {
  useDocumentTitle('GitHub sign-in unavailable');
  return (
    <main className={`flex ${appViewportHeight()} w-full overflow-y-auto bg-slate-50 px-4 py-6`}>
      <section aria-labelledby="github-renewal-title" className="m-auto w-full max-w-lg rounded-lg border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <img src={publicAssetUrl('/media/logo-and-name.png')} alt="ProPR" className="mb-5 h-8 w-auto" />
        <h1 id="github-renewal-title" className="text-xl font-semibold text-slate-950">
          GitHub sign-in can’t be renewed right now
        </h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">
          You’re still signed in. Try again in a moment, or sign out to sign in again.
        </p>
        <div className="mt-5 flex flex-wrap gap-3">
          <button
            type="button"
            disabled={retrying}
            onClick={() => { void retry().catch(() => undefined); }}
            className="min-h-11 rounded-md bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 disabled:opacity-60"
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
          <button
            type="button"
            onClick={() => { void logout(); }}
            className="min-h-11 rounded-md border border-slate-300 px-4 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2"
          >
            Sign out
          </button>
        </div>
      </section>
    </main>
  );
};

const CompatibilityBlocked: React.FC<{ title: string; message: string }> = ({ title, message }) => (
  <div className="flex min-h-screen items-center justify-center bg-gray-50 px-4">
    <div className="w-full max-w-lg rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
      <div className="text-sm font-medium uppercase tracking-wide text-red-600">Hosted UI unavailable</div>
      <h1 className="mt-2 text-2xl font-semibold text-gray-950">{title}</h1>
      <p className="mt-3 text-sm leading-6 text-gray-600">{message}</p>
      <div className="mt-5 rounded-md bg-gray-50 p-3 text-sm text-gray-600">
        Update or restart the local ProPR stack, then reload this page.
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="mt-5 inline-flex items-center justify-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
      >
        Reload
      </button>
    </div>
  </div>
);

const HostedConnectionBlocked: React.FC<{ title: string; message: string }> = ({ title, message }) => (
  <div className="flex min-h-screen items-center justify-center bg-gray-50 px-4">
    <div className="w-full max-w-lg rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
      <div className="text-sm font-medium uppercase tracking-wide text-blue-600">Hosted UI</div>
      <h1 className="mt-2 text-2xl font-semibold text-gray-950">{title}</h1>
      <p className="mt-3 text-sm leading-6 text-gray-600">{message}</p>
      <div className="mt-5 rounded-md bg-gray-50 p-3 text-sm text-gray-600">
        Run <code className="font-mono">propr tunnel setup</code> from ProPR Connect, then open the hosted UI link it prints.
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="mt-5 inline-flex items-center justify-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
      >
        Reload
      </button>
    </div>
  </div>
);

const HostedOAuthCompletion: React.FC = () => (
  <div className="flex min-h-screen items-center justify-center bg-gray-50 px-4">
    <main className="text-center">
      <img src={publicAssetUrl('/media/logo-and-name.png')} alt="ProPR" className="mx-auto mb-4 h-12 w-auto" />
      <h1 className="text-xl font-semibold text-gray-950">GitHub sign-in complete</h1>
      <p className="mt-3 text-sm text-gray-600">You can close this window and return to ProPR.</p>
    </main>
  </div>
);

const PermissionRequired: React.FC<{
  permission: InstancePermission;
  children: React.ReactNode;
}> = ({ permission, children }) => {
  const user = useCurrentUser();
  const allowed = userHasPermission(user, permission);
  // The page names itself in the tab; this screen stands in for it.
  useDocumentTitle('Administrator access required', !allowed);
  if (allowed) return children;
  return (
    <div className="mx-auto max-w-2xl py-20 text-center">
      <h1 className="text-2xl font-semibold text-gray-900">Administrator access required</h1>
      <p className="mt-3 text-sm text-gray-600">
        Your instance role does not allow you to manage this installation.
      </p>
    </div>
  );
};

export const HostedFlowRouteSync: React.FC<{ hostname?: string }> = ({ hostname }) => {
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    const currentPath = `${location.pathname}${location.search}${location.hash}`;
    const nextPath = pathWithActiveHostedTunnelFlow(currentPath, hostname);
    if (nextPath !== currentPath) navigate(nextPath, { replace: true, state: location.state });
  }, [hostname, location, navigate]);

  return null;
};

export const NotFoundRouteContent: React.FC<{ hostname?: string }> = ({ hostname }) => (
  <NotFound backTo={pathWithActiveHostedTunnelFlow('/', hostname)} />
);

const AppContent: React.FC = () => {
  const [socketConnected, setSocketConnected] = useState(false);
  const { isDemoMode, isLoading: isDemoModeLoading } = useDemoMode();
  const {
    currentUser,
    currentUserAbsent,
    currentUserLoading,
    isInitialLoading,
    githubRenewalUnavailable,
    currentUserRefreshing,
    refreshCurrentUser,
  } = useCurrentUserBootstrap({ isDemoMode, socketConnected });

  useEffect(() => {
    preloadInitialRouteChunk(currentUiPathname());
  }, []);

  // Keep the provider mounted for lifecycle attribution, but do not construct a
  // socket until the active desktop scope has an authenticated REST user.
  const content = githubRenewalUnavailable ? (
    <GitHubRenewalNotice retry={refreshCurrentUser} retrying={currentUserRefreshing} />
  ) : isDemoModeLoading || isInitialLoading ? <LoadingSpinner /> : (
      <ToastProvider>
        <AppViewport banner={<DemoModeBanner />} offset={isDemoMode}>
            <AuthProvider user={currentUser} refreshUser={refreshCurrentUser}>
              <DesktopTaskNotificationAdapter />
              <BrowserPushProvider>
                <NotificationCenterProvider key={currentUser?.id ?? (isDemoMode ? 'demo' : 'anonymous')}>
                  <Router>
                <HostedFlowRouteSync />
                {isDesktopRuntime() && <DesktopNativeNavigationObserver />}
                <SystemStatusProvider disabled={currentUser === null}>
                <ConnectAccountProvider disabled={isDemoMode || currentUser === null}>
                  <RouteChunkErrorBoundary>
                    <Suspense fallback={<LoadingSpinner />}>
                      <Routes>
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/desktop/pairing" element={<DesktopPairingPage />} />
                    <Route path="/revert" element={<RevertPage />} />
                    <Route
                      path="/"
                      element={
                        <Layout>
                          <Dashboard />
                        </Layout>
                      }
                    />
                    <Route path="/inbox" element={<Layout><InboxPage /></Layout>} />
                    <Route path="/analytics" element={<Layout><AnalyticsPage /></Layout>} />
                    {/* One route for the list and a selected repository
                        (`/repositories/<owner>/<repo>`), so selecting one keeps
                        the page mounted. */}
                    <Route
                      path="/repositories/*"
                      element={
                        <Layout>
                          <RepositoriesPage />
                        </Layout>
                      }
                    />
                    <Route
                      path="/tasks"
                      element={
                        <Layout>
                          <TasksPage />
                        </Layout>
                      }
                    />
                    <Route path="/tasks/new" element={<Layout><TasksPage /><NewTaskPage /></Layout>} />
                    <Route
                      path="/tasks/:taskId"
                      element={
                        <Layout>
                          <TasksPage />
                        </Layout>
                      }
                    />
                    <Route path="/goals/:goalId?" element={<Layout><GoalsPage /></Layout>} />
                    <Route path="/automations/:definitionId?" element={<Layout><AgentsPage /></Layout>} />
                    <Route path="/automations/new" element={<Layout><AgentsPage isNew /></Layout>} />
                    <Route path="/automations/:definitionId/runs/:runId?" element={<Layout><AgentsPage section="runs" /></Layout>} />
                    <Route path="/agents/*" element={<LegacyAgentsRedirect />} />
                    <Route
                      path="/studio/new"
                      element={
                        <Layout>
                          <PlanStudioPage isNew />
                        </Layout>
                      }
                    />
                    <Route
                      path="/studio/:draftId"
                      element={
                        <Layout>
                          <PlanStudioPage />
                        </Layout>
                      }
                    />
                    <Route
                      path="/plans"
                      element={
                        <Layout>
                          <PlansPage />
                        </Layout>
                      }
                    />
                    <Route
                      path="/ai-agents"
                      element={
                        <Layout>
                          <PermissionRequired permission="instance.manage_agents">
                            <AiAgentsPage />
                          </PermissionRequired>
                        </Layout>
                      }
                    />
                    <Route
                      path="/settings"
                      element={
                        <Layout>
                          <SettingsPage />
                        </Layout>
                      }
                    />
                    <Route
                      path="/admin/members"
                      element={
                        <Layout>
                          <PermissionRequired permission="instance.manage_members">
                            <AccessManagementPage />
                          </PermissionRequired>
                        </Layout>
                      }
                    />
                    <Route
                      path="/summaries/:owner/:repo"
                      element={
                        <Layout>
                          <SummaryBrowserPage />
                        </Layout>
                      }
                    />
                    <Route
                      path="/llm-logs"
                      element={
                        <Layout>
                          <LlmLogsPage />
                        </Layout>
                      }
                    />
                    <Route
                      path="/mcp-logs"
                      element={
                        <Layout>
                          <PermissionRequired permission="instance.manage_settings">
                            <McpLogsPage />
                          </PermissionRequired>
                        </Layout>
                      }
                    />
                    <Route
                      path="*"
                      element={
                        <Layout>
                          <NotFoundRouteContent />
                        </Layout>
                      }
                    />
                      </Routes>
                    </Suspense>
                  </RouteChunkErrorBoundary>
                </ConnectAccountProvider>
                </SystemStatusProvider>
                  </Router>
                </NotificationCenterProvider>
              </BrowserPushProvider>
            </AuthProvider>
        </AppViewport>
      </ToastProvider>
  );

  const disableReasons = {
    demoModeLoading: isDemoModeLoading,
    demoMode: isDemoMode,
    currentUserLoading,
    currentUserAbsent,
  };
  const socketDisabled = githubRenewalUnavailable || Object.values(disableReasons).some(Boolean);
  return (
    <SocketProvider
      onConnectionChange={setSocketConnected}
      onAuthenticationError={refreshCurrentUser}
      disabled={socketDisabled}
      disableReasons={disableReasons}
    >
      <SocketBootstrap disabled={socketDisabled}
        identity={currentUser?.id ?? 'anonymous'} fallback={<LoadingSpinner />}>
        {content}
      </SocketBootstrap>
    </SocketProvider>
  );
};

const WebApp: React.FC = () => {
  // The compatibility gate only applies to the hosted UI — a single static bundle
  // serving many per-instance proxies, where the UI and API are versioned
  // independently. On a local/self-hosted origin the UI and API ship together, so
  // there is nothing to gate: start 'ready' (no spinner flash, no network
  // round-trip) and keep local development working (issue #1627).
  const isHosted = isHostedUiOrigin(window.location.hostname);
  const isHostedOAuthCompletion = isHostedOAuthCompletionRoute(
    window.location.hostname,
    window.location.pathname,
    window.location.search
  );
  const connectionIssue = isHostedOAuthCompletion
    ? null
    : getRuntimeApiBaseUrlState().issue ?? hostedUiConnectionIssue(
      window.location.hostname,
      window.__PROPR_CONFIG__,
      window.location.search
    );
  const [compatibility, setCompatibility] = useState<CompatibilityState>(
    isHosted && !isHostedOAuthCompletion && !connectionIssue ? { status: 'checking' } : { status: 'ready' }
  );
  useEffect(() => {
    if (!isHosted || isHostedOAuthCompletion || connectionIssue) return;
    let cancelled = false;

    checkProprApiCompatibility()
      .then((result) => {
        if (cancelled) return;
        if (result.compatible) {
          setCompatibility({ status: 'ready' });
          return;
        }
        // An API that predates the compatibility endpoint (reason 'missing')
        // is treated as a soft warning, not a hard wall: during rollout an
        // otherwise-working stack may simply not publish metadata yet, and we
        // don't want to trap mid-upgrade users on a blocking screen. Only a
        // definitive version mismatch (too_old/too_new/unsupported) hard-blocks.
        // TODO(rollout): this 'missing' soft-warning is a temporary v1 allowance
        // (see docs/docs/operations/deployment.md). Once publishing the
        // compatibility contract is a baseline expectation, treat 'missing' as a
        // hard block like any other mismatch.
        if (result.reason === 'missing') {
          console.warn(`[propr] ${result.message}`);
          setCompatibility({ status: 'ready' });
          return;
        }
        setCompatibility({
          status: 'blocked',
          title: 'ProPR version mismatch',
          message: result.message,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // A failed check (network error, API momentarily unreachable at load, an
        // unexpected HTTP status) is treated as transient: render the app rather
        // than hard-blocking it, so the normal auth/demo flow and per-component
        // error handling can surface the problem (and recover once the API is up)
        // instead of trapping the user on a screen with no retry. Only a confirmed
        // incompatibility above blocks.
        const message = error instanceof ProprCompatibilityCheckError || error instanceof Error
          ? error.message
          : 'Cannot check the local ProPR API compatibility.';
        console.warn(`[propr] ProPR compatibility check failed, continuing: ${message}`);
        setCompatibility({ status: 'ready' });
      });

    return () => {
      cancelled = true;
    };
  }, [isHosted, isHostedOAuthCompletion, connectionIssue]);

  if (isHostedOAuthCompletion) {
    return <HostedOAuthCompletion />;
  }
  if (connectionIssue) {
    return <HostedConnectionBlocked title={connectionIssue.title} message={connectionIssue.message} />;
  }
  if (compatibility.status === 'checking') return <LoadingSpinner />;
  if (compatibility.status === 'blocked') {
    return <CompatibilityBlocked title={compatibility.title} message={compatibility.message} />;
  }

  return (
    <DemoModeProvider>
      <AppContent />
    </DemoModeProvider>
  )
}

export default function App() { return <DesktopPresentationBoundary fallback={<WebApp />} desktop={<DemoModeProvider><AppContent /></DemoModeProvider>} />; }
