import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ActiveSessionSummary, AuthSessionResponse } from '@sonoran-hub/contracts';

import {
  ApiError,
  changeOwnerPassword,
  fetchActiveSessions,
  logoutAllSessions,
  logoutSession,
} from '../api/client.js';
import { formatRelativeAge, formatTimestamp } from '../capacityViewModel.js';
import type { OnNavigate } from '../components/AppShell.js';

export interface SettingsPageProps {
  readonly session: AuthSessionResponse;
  readonly onSignedOut: () => void;
  readonly onNavigate?: OnNavigate;
}

type SessionsLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'success'; readonly sessions: readonly ActiveSessionSummary[] };

export function SettingsPage({ session, onSignedOut, onNavigate }: SettingsPageProps) {
  const [sessionsState, setSessionsState] = useState<SessionsLoadState>({ status: 'loading' });
  const [signingOut, setSigningOut] = useState(false);
  const [signingOutAll, setSigningOutAll] = useState(false);
  const [confirmSignOutAll, setConfirmSignOutAll] = useState(false);
  const [signOutError, setSignOutError] = useState<string | undefined>();

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [passwordSuccess, setPasswordSuccess] = useState<string | undefined>();

  const loadSessions = useCallback(async (signal?: AbortSignal) => {
    setSessionsState({ status: 'loading' });
    try {
      const response = await fetchActiveSessions(signal);
      if (signal?.aborted) return;
      setSessionsState({ status: 'success', sessions: response.sessions });
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        return;
      }
      setSessionsState({
        status: 'error',
        message: error instanceof Error ? error.message : 'Unable to load active sessions.',
      });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadSessions(controller.signal);
    return () => controller.abort();
  }, [loadSessions]);

  const handleSignOut = async () => {
    if (signingOut || signingOutAll) return;
    setSigningOut(true);
    setSignOutError(undefined);
    try {
      await logoutSession();
      onSignedOut();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onSignedOut();
        return;
      }
      setSignOutError(error instanceof Error ? error.message : 'Sign-out request failed.');
      setSigningOut(false);
    }
  };

  const handleSignOutAll = async () => {
    if (signingOut || signingOutAll) return;
    setSigningOutAll(true);
    setSignOutError(undefined);
    try {
      await logoutAllSessions();
      onSignedOut();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onSignedOut();
        return;
      }
      setSignOutError(
        error instanceof Error ? error.message : 'Could not revoke all active sessions.',
      );
      setSigningOutAll(false);
    }
  };

  const handlePasswordChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (changingPassword) return;

    setPasswordError(undefined);
    setPasswordSuccess(undefined);

    if (!currentPassword) {
      setPasswordError('Enter your current password.');
      return;
    }
    if (newPassword.length < 12) {
      setPasswordError('New password must be at least 12 characters.');
      return;
    }

    setChangingPassword(true);
    try {
      const result = await changeOwnerPassword({
        currentPassword,
        newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setShowNewPassword(false);
      const revokedNote =
        result.revokedSessions > 0
          ? ` ${result.revokedSessions} other session${result.revokedSessions === 1 ? ' was' : 's were'} signed out.`
          : '';
      setPasswordSuccess(`Password updated.${revokedNote}`);
      void loadSessions();
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.code === 'invalid_credentials') {
          setPasswordError('Current password is incorrect.');
        } else {
          setPasswordError(error.message);
        }
      } else {
        setPasswordError('Unable to reach the Hub API to change password.');
      }
    } finally {
      setChangingPassword(false);
    }
  };

  return (
    <main className="content">
      <section className="page-heading">
        <div>
          <p className="eyebrow">Owner security</p>
          <h2>Settings</h2>
          <p>Manage active device sessions, lost-phone revocation, and owner credentials.</p>
        </div>
        {session.username ? <span className="updated">Signed in as {session.username}</span> : null}
      </section>

      <div className="settings-stack">
        <section aria-labelledby="session-controls-heading" className="settings-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Session controls</p>
              <h3 id="session-controls-heading">Account &amp; Device Revocation</h3>
            </div>
          </div>

          <p className="settings-copy">
            Owner: <strong>{session.username ?? 'owner'}</strong>
            {session.expiresAt ? (
              <>
                {' · '}Current session expires <strong>{formatTimestamp(session.expiresAt)}</strong>
              </>
            ) : null}
          </p>

          {signOutError ? (
            <div className="form-alert" role="alert">
              <strong>Session action failed</strong>
              <span>{signOutError}</span>
            </div>
          ) : null}

          <div className="settings-actions">
            <button
              className="button"
              disabled={signingOut || signingOutAll}
              onClick={() => void handleSignOut()}
              type="button"
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>

            {confirmSignOutAll ? (
              <div
                aria-label="Confirm sign out all devices"
                className="action-confirmation"
                role="group"
              >
                <strong>Revoke every active session?</strong>
                <span>
                  This immediately signs out all phones, tablets, and desktop browsers, including
                  this device.
                </span>
                <div className="action-buttons">
                  <button
                    className="button button-muted"
                    disabled={signingOutAll}
                    onClick={() => setConfirmSignOutAll(false)}
                    type="button"
                  >
                    Cancel
                  </button>
                  <button
                    className="button button-danger"
                    disabled={signingOutAll}
                    onClick={() => void handleSignOutAll()}
                    type="button"
                  >
                    {signingOutAll ? 'Revoking all…' : 'Confirm sign out all'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                className="button button-danger"
                disabled={signingOut || signingOutAll}
                onClick={() => setConfirmSignOutAll(true)}
                type="button"
              >
                Sign out all devices
              </button>
            )}
          </div>
        </section>

        <section aria-labelledby="active-sessions-heading" className="settings-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Connected browsers</p>
              <h3 id="active-sessions-heading">Active Sessions</h3>
            </div>
            <button
              className="button button-muted"
              disabled={sessionsState.status === 'loading'}
              onClick={() => void loadSessions()}
              type="button"
            >
              {sessionsState.status === 'loading' ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          {sessionsState.status === 'loading' ? (
            <div className="state-panel">Loading active sessions…</div>
          ) : null}

          {sessionsState.status === 'error' ? (
            <div className="state-panel state-error" role="alert">
              <strong>Could not load sessions</strong>
              <span>{sessionsState.message}</span>
            </div>
          ) : null}

          {sessionsState.status === 'success' && sessionsState.sessions.length === 0 ? (
            <div className="state-panel">No active sessions reported.</div>
          ) : null}

          {sessionsState.status === 'success' && sessionsState.sessions.length > 0 ? (
            <div className="session-list">
              {sessionsState.sessions.map((item) => (
                <article className="session-row" key={item.id}>
                  <div className="session-row-header">
                    <strong>{summarizeUserAgent(item.userAgent)}</strong>
                    {item.current ? (
                      <span className="state-badge badge-available">Current device</span>
                    ) : (
                      <span className="state-badge freshness-unknown">Active</span>
                    )}
                  </div>
                  {item.userAgent ? <p className="session-ua">{item.userAgent}</p> : null}
                  <div className="session-meta">
                    <span>Last active: {formatRelativeAge(item.lastSeenAt)}</span>
                    <span>Created: {formatTimestamp(item.createdAt)}</span>
                    <span>Expires: {formatTimestamp(item.expiresAt)}</span>
                  </div>
                </article>
              ))}
            </div>
          ) : null}
        </section>

        <section aria-labelledby="change-password-heading" className="settings-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Credentials</p>
              <h3 id="change-password-heading">Change Password</h3>
            </div>
          </div>

          {passwordError ? (
            <div className="form-alert" id="change-password-error" role="alert">
              <strong>Password change failed</strong>
              <span>{passwordError}</span>
            </div>
          ) : null}

          {passwordSuccess ? (
            <div className="form-status" role="status">
              {passwordSuccess}
            </div>
          ) : null}

          <form
            action="/api/auth/change-password"
            aria-labelledby="change-password-heading"
            className="form-stack settings-form"
            method="post"
            noValidate
            onSubmit={(event) => void handlePasswordChange(event)}
          >
            <input
              aria-hidden="true"
              autoComplete="username"
              className="visually-hidden"
              name="username"
              readOnly
              tabIndex={-1}
              type="text"
              value={session.username ?? 'owner'}
            />

            <div className="form-field">
              <label htmlFor="current-password">Current password</label>
              <input
                aria-describedby={passwordError ? 'change-password-error' : undefined}
                autoComplete="current-password"
                enterKeyHint="next"
                id="current-password"
                maxLength={1024}
                name="currentPassword"
                onChange={(event) => {
                  setCurrentPassword(event.target.value);
                  if (passwordError) setPasswordError(undefined);
                }}
                required
                type="password"
                value={currentPassword}
              />
            </div>

            <div className="form-field">
              <div className="form-label-row">
                <label htmlFor="new-password">New password</label>
                <button
                  aria-describedby="new-password-toggle-note"
                  aria-label={showNewPassword ? 'Hide new password' : 'Show new password'}
                  aria-pressed={showNewPassword}
                  className="password-toggle"
                  onClick={() => setShowNewPassword((current) => !current)}
                  type="button"
                >
                  {showNewPassword ? 'Hide' : 'Show'}
                </button>
                <span className="visually-hidden" id="new-password-toggle-note">
                  Displays your new password as plain text on the screen when pressed.
                </span>
              </div>
              <input
                aria-describedby={
                  passwordError ? 'new-password-help change-password-error' : 'new-password-help'
                }
                autoComplete="new-password"
                enterKeyHint="done"
                id="new-password"
                maxLength={1024}
                minLength={12}
                name="newPassword"
                onChange={(event) => {
                  setNewPassword(event.target.value);
                  if (passwordError) setPasswordError(undefined);
                }}
                required
                type={showNewPassword ? 'text' : 'password'}
                value={newPassword}
              />
              <span className="form-hint" id="new-password-help">
                At least 12 characters. Updating your password automatically revokes all other
                active device sessions.
              </span>
            </div>

            <div>
              <button className="button button-primary" disabled={changingPassword} type="submit">
                {changingPassword ? 'Updating password…' : 'Update password'}
              </button>
            </div>
          </form>
        </section>

        <section aria-labelledby="linear-import-settings-heading" className="settings-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Migration &amp; Onboarding</p>
              <h3 id="linear-import-settings-heading">Linear Workspace Import</h3>
            </div>
          </div>

          <p className="settings-copy">
            Import projects, tickets, comments, and blocking dependencies from Linear via GraphQL
            API or CSV export. One-time personal API keys stay strictly in browser memory and Linear
            is never modified.
          </p>

          <div className="settings-actions">
            <a className="button" href="/import" onClick={onNavigate}>
              Open Linear Import Wizard →
            </a>
          </div>
        </section>
      </div>
    </main>
  );
}

function summarizeUserAgent(userAgent: string | null): string {
  if (!userAgent) {
    return 'Browser or PWA session';
  }
  const lower = userAgent.toLowerCase();
  const platform = lower.includes('android')
    ? 'Android'
    : lower.includes('iphone') || lower.includes('ipad')
      ? 'iOS'
      : lower.includes('linux')
        ? 'Linux'
        : lower.includes('mac os') || lower.includes('macintosh')
          ? 'macOS'
          : lower.includes('windows')
            ? 'Windows'
            : 'Device';
  const browser = lower.includes('edg/')
    ? 'Edge'
    : lower.includes('firefox/')
      ? 'Firefox'
      : lower.includes('chrome/')
        ? 'Chrome'
        : lower.includes('safari/')
          ? 'Safari'
          : 'Browser';
  return `${browser} on ${platform}`;
}
