import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import type { AuthSessionResponse } from '@sonoran-hub/contracts';

import { fetchAuthSession, onUnauthorized } from './api/client.js';
import { AppShell } from './components/AppShell.js';
import { CapacityPage } from './pages/CapacityPage.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { ImportPage } from './pages/ImportPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { MachinesPage } from './pages/MachinesPage.js';
import { ProjectDetailPage } from './pages/ProjectDetailPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { RunsPage } from './pages/RunsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

type AuthBootState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | {
      readonly status: 'unauthenticated';
      readonly configured: boolean;
      readonly sessionExpiredNotice?: boolean;
    }
  | { readonly status: 'authenticated'; readonly session: AuthSessionResponse };

interface RouteLocation {
  readonly path: string;
  readonly search: string;
}

function readWindowLocation(): RouteLocation {
  return {
    path: normalizePathname(window.location.pathname),
    search: window.location.search,
  };
}

export function App() {
  const [route, setRoute] = useState<RouteLocation>(() => readWindowLocation());
  const [authState, setAuthState] = useState<AuthBootState>({ status: 'loading' });

  const bootstrapSession = useCallback(async (signal?: AbortSignal) => {
    setAuthState({ status: 'loading' });
    try {
      const session = await fetchAuthSession(signal);
      if (signal?.aborted) return;
      if (session.authenticated) {
        setAuthState({ status: 'authenticated', session });
      } else {
        setAuthState({ status: 'unauthenticated', configured: session.configured });
      }
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        return;
      }
      setAuthState({
        status: 'error',
        message:
          error instanceof Error ? error.message : 'Unable to verify session with Sonoran Hub API.',
      });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void bootstrapSession(controller.signal);
    return () => controller.abort();
  }, [bootstrapSession]);

  useEffect(() => {
    return onUnauthorized(() => {
      setAuthState({
        status: 'unauthenticated',
        configured: true,
        sessionExpiredNotice: true,
      });
    });
  }, []);

  useEffect(() => {
    const handleNavigation = () => setRoute(readWindowLocation());
    window.addEventListener('popstate', handleNavigation);
    return () => window.removeEventListener('popstate', handleNavigation);
  }, []);

  const onNavigate = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const href = event.currentTarget.getAttribute('href');
    if (!href || !href.startsWith('/') || href.includes('#')) {
      return;
    }
    event.preventDefault();
    const { path: targetPath, search: targetSearch } = splitHref(href);
    const nextUrl = `${targetPath}${targetSearch}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.pushState({}, '', nextUrl);
    }
    setRoute({ path: targetPath, search: targetSearch });
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const clearRouteSearch = useCallback(() => {
    const cleanPath = normalizePathname(window.location.pathname);
    if (window.location.search) {
      window.history.replaceState({}, '', cleanPath);
    }
    setRoute((prev) => (prev.search ? { ...prev, search: '' } : prev));
  }, []);

  const handleAuthenticated = useCallback((session: AuthSessionResponse) => {
    setAuthState({ status: 'authenticated', session });
  }, []);

  const handleSignedOut = useCallback(() => {
    setAuthState({ status: 'unauthenticated', configured: true });
  }, []);

  if (authState.status === 'loading') {
    return (
      <div className="auth-boot-shell">
        <div className="state-panel auth-boot-card" role="status">
          <strong>Connecting to Sonoran Hub…</strong>
          <span>Verifying owner session.</span>
        </div>
      </div>
    );
  }

  if (authState.status === 'error') {
    return (
      <div className="auth-boot-shell">
        <div className="state-panel state-error auth-boot-card" role="alert">
          <strong>Hub API unreachable</strong>
          <span>{authState.message}</span>
          <div>
            <button className="button" onClick={() => void bootstrapSession()} type="button">
              Retry connection
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (authState.status === 'unauthenticated') {
    return (
      <LoginPage
        configured={authState.configured}
        onAuthenticated={handleAuthenticated}
        sessionExpiredNotice={authState.sessionExpiredNotice}
      />
    );
  }

  return (
    <AppShell
      currentPath={route.path}
      onNavigate={onNavigate}
      username={authState.session.username}
    >
      {renderRoute(route, authState.session, onNavigate, clearRouteSearch, handleSignedOut)}
    </AppShell>
  );
}

function renderRoute(
  route: RouteLocation,
  session: AuthSessionResponse,
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void,
  clearRouteSearch: () => void,
  onSignedOut: () => void,
) {
  const { path, search } = route;
  if (path === '/usage' || path === '/capacity') {
    return <CapacityPage />;
  }
  if (path === '/machines') {
    return <MachinesPage />;
  }
  if (path === '/projects') {
    const params = new URLSearchParams(search);
    const initialCreateOpen = params.get('new') === '1';
    return (
      <ProjectsPage
        initialCreateOpen={initialCreateOpen}
        onConsumedInitialCreate={clearRouteSearch}
        onNavigate={onNavigate}
      />
    );
  }
  if (path.startsWith('/projects/')) {
    const rawId = path.slice('/projects/'.length);
    let projectId: string;
    try {
      projectId = decodeURIComponent(rawId);
    } catch {
      projectId = rawId;
    }
    return (
      <ProjectDetailPage
        onNavigate={onNavigate}
        onNavigateToProjects={() => {
          window.history.pushState({}, '', '/projects');
          window.dispatchEvent(new PopStateEvent('popstate'));
        }}
        projectId={projectId}
        username={session.username}
      />
    );
  }
  if (path === '/import' || path.startsWith('/import/')) {
    return <ImportPage onNavigate={onNavigate} />;
  }
  if (path === '/runs' || path.startsWith('/runs/')) {
    return <RunsPage onNavigate={onNavigate} />;
  }
  if (path === '/settings') {
    return <SettingsPage onNavigate={onNavigate} onSignedOut={onSignedOut} session={session} />;
  }
  return <DashboardPage onNavigate={onNavigate} />;
}

function splitHref(href: string): RouteLocation {
  const queryIndex = href.indexOf('?');
  if (queryIndex === -1) {
    return { path: normalizePathname(href), search: '' };
  }
  return {
    path: normalizePathname(href.slice(0, queryIndex)),
    search: href.slice(queryIndex),
  };
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/') {
    return '/';
  }
  return pathname.replace(/\/+$/, '') || '/';
}
