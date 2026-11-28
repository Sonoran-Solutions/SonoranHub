import type { MouseEvent, ReactNode } from 'react';

export type OnNavigate = (event: MouseEvent<HTMLAnchorElement>) => void;

interface NavItem {
  readonly id: 'dashboard' | 'projects' | 'import' | 'runs' | 'machines' | 'usage' | 'settings';
  readonly label: string;
  readonly href: string;
  readonly isActive: (path: string) => boolean;
}

const DESKTOP_NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'dashboard',
    label: 'Dashboard',
    href: '/',
    isActive: (path) => path === '/',
  },
  {
    id: 'projects',
    label: 'Projects',
    href: '/projects',
    isActive: (path) => path === '/projects' || path.startsWith('/projects/'),
  },
  {
    id: 'import',
    label: 'Import',
    href: '/import',
    isActive: (path) => path === '/import' || path.startsWith('/import/'),
  },
  {
    id: 'runs',
    label: 'Runs',
    href: '/runs',
    isActive: (path) => path === '/runs' || path.startsWith('/runs/'),
  },
  {
    id: 'machines',
    label: 'Machines',
    href: '/machines',
    isActive: (path) => path === '/machines',
  },
  {
    id: 'usage',
    label: 'Usage',
    href: '/usage',
    isActive: (path) => path === '/usage' || path === '/capacity',
  },
  {
    id: 'settings',
    label: 'Settings',
    href: '/settings',
    isActive: (path) => path === '/settings',
  },
];

const MOBILE_NAV_ITEMS: readonly NavItem[] = DESKTOP_NAV_ITEMS.filter(
  (item) => item.id !== 'machines' && item.id !== 'import',
);

export interface AppShellProps {
  readonly currentPath: string;
  readonly username?: string;
  readonly onNavigate: OnNavigate;
  readonly children: ReactNode;
}

export function AppShell({ currentPath, username, onNavigate, children }: AppShellProps) {
  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Sonoran Solutions</p>
          <h1>
            <a className="brand-link" href="/" onClick={onNavigate}>
              Sonoran Hub
            </a>
          </h1>
        </div>
        <a
          aria-label={username ? `Signed in as ${username}. Open Settings.` : 'Open Settings'}
          className="status-pill status-pill-link"
          href="/settings"
          onClick={onNavigate}
        >
          {username ? `Owner · ${username}` : 'Authenticated session'}
        </a>
      </header>

      <div className="workspace">
        <nav aria-label="Primary navigation" className="sidebar">
          {DESKTOP_NAV_ITEMS.map((item) => {
            const active = item.isActive(currentPath);
            return (
              <a
                aria-current={active ? 'page' : undefined}
                className={active ? 'nav-item active' : 'nav-item'}
                href={item.href}
                key={item.id}
                onClick={onNavigate}
              >
                <NavIcon id={item.id} />
                <span>{item.label}</span>
              </a>
            );
          })}
        </nav>

        {children}
      </div>

      <nav aria-label="Mobile navigation" className="mobile-bottom-nav">
        {MOBILE_NAV_ITEMS.map((item) => {
          const active = item.isActive(currentPath);
          return (
            <a
              aria-current={active ? 'page' : undefined}
              className={active ? 'mobile-nav-item active' : 'mobile-nav-item'}
              href={item.href}
              key={item.id}
              onClick={onNavigate}
            >
              <NavIcon id={item.id} />
              <span>{item.label}</span>
            </a>
          );
        })}
      </nav>
    </div>
  );
}

function NavIcon({ id }: { id: NavItem['id'] }) {
  switch (id) {
    case 'dashboard':
      return (
        <svg
          aria-hidden="true"
          className="nav-icon"
          fill="none"
          focusable="false"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          viewBox="0 0 24 24"
        >
          <rect height="7" rx="1.5" width="7" x="3" y="3" />
          <rect height="7" rx="1.5" width="7" x="14" y="3" />
          <rect height="7" rx="1.5" width="7" x="3" y="14" />
          <rect height="7" rx="1.5" width="7" x="14" y="14" />
        </svg>
      );
    case 'projects':
      return (
        <svg
          aria-hidden="true"
          className="nav-icon"
          fill="none"
          focusable="false"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          viewBox="0 0 24 24"
        >
          <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />
        </svg>
      );
    case 'import':
      return (
        <svg
          aria-hidden="true"
          className="nav-icon"
          fill="none"
          focusable="false"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          viewBox="0 0 24 24"
        >
          <path d="M12 3v11" />
          <path d="m8 10 4 4 4-4" />
          <path d="M4 16.5v1A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-1" />
        </svg>
      );
    case 'runs':
      return (
        <svg
          aria-hidden="true"
          className="nav-icon"
          fill="none"
          focusable="false"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          viewBox="0 0 24 24"
        >
          <circle cx="12" cy="12" r="9" />
          <polygon fill="currentColor" points="10,8.5 16,12 10,15.5" stroke="none" />
        </svg>
      );
    case 'machines':
      return (
        <svg
          aria-hidden="true"
          className="nav-icon"
          fill="none"
          focusable="false"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          viewBox="0 0 24 24"
        >
          <rect height="6" rx="1.5" width="18" x="3" y="4" />
          <rect height="6" rx="1.5" width="18" x="3" y="14" />
          <circle cx="7" cy="7" fill="currentColor" r="1" stroke="none" />
          <circle cx="7" cy="17" fill="currentColor" r="1" stroke="none" />
        </svg>
      );
    case 'usage':
      return (
        <svg
          aria-hidden="true"
          className="nav-icon"
          fill="none"
          focusable="false"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          viewBox="0 0 24 24"
        >
          <path d="M4 19h16" />
          <path d="M7 16v-5" />
          <path d="M12 16V7" />
          <path d="M17 16v-8" />
        </svg>
      );
    case 'settings':
      return (
        <svg
          aria-hidden="true"
          className="nav-icon"
          fill="none"
          focusable="false"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          viewBox="0 0 24 24"
        >
          <circle cx="12" cy="12" r="3.2" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.82-.33 1.7 1.7 0 0 0-1 1.54V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.08-1.54 1.7 1.7 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .33-1.82 1.7 1.7 0 0 0-1.54-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.54-1.08 1.7 1.7 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.82.33H9a1.7 1.7 0 0 0 1-1.54V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.54 1.7 1.7 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.33 1.82V9c.26.6.85 1 1.54 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z" />
        </svg>
      );
  }
}
