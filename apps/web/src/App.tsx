import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import type { AuthSessionResponse } from '@sonoran-hub/contracts';

import { fetchAuthSession, onUnauthorized } from './api/client.js';
import { AppShell } from './components/AppShell.js';
import { CapacityPage } from './pages/CapacityPage.js';
import { DashboardPage } from './pages/DashboardPage.js';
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

export function App() {
  const [path, setPath] = useState(() => normalizePathname(window.location.pathname));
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
    const handleNavigation = () => setPath(normalizePathname(window.location.pathname));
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
    const targetPath = normalizePathname(href);
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
    setPath(targetPath);
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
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
    <AppShell currentPath={path} onNavigate={onNavigate} username={authState.session.username}>
      {renderRoute(path, authState.session, onNavigate, handleSignedOut)}
    </AppShell>
  );
}

function renderRoute(
  path: string,
  session: AuthSessionResponse,
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void,
  onSignedOut: () => void,
) {
  if (path === '/usage' || path === '/capacity') {
    return <CapacityPage />;
  }
  if (path === '/machines') {
    return <MachinesPage />;
  }
  if (path === '/projects') {
    return <ProjectsPage onNavigate={onNavigate} />;
  }
  if (path.startsWith('/projects/')) {
    const rawId = path.slice('/projects/'.length);
    let projectId: string;
    try {
      projectId = decodeURIComponent(rawId);
    } catch {
      projectId = rawId;
    }
    return <ProjectDetailPage onNavigate={onNavigate} projectId={projectId} />;
  }
  if (path === '/runs' || path.startsWith('/runs/')) {
    return <RunsPage onNavigate={onNavigate} />;
  }
  if (path === '/settings') {
    return <SettingsPage onSignedOut={onSignedOut} session={session} />;
  }
  return <DashboardPage onNavigate={onNavigate} />;
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/') {
    return '/';
  }
  return pathname.replace(/\/+$/, '') || '/';
}
