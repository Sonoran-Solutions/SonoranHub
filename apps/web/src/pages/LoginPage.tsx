import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AuthSessionResponse } from '@sonoran-hub/contracts';

import { ApiError, loginOwner } from '../api/client.js';

export interface LoginPageProps {
  readonly configured: boolean;
  readonly sessionExpiredNotice?: boolean;
  readonly onAuthenticated: (session: AuthSessionResponse) => void;
}

export function LoginPage({
  configured,
  sessionExpiredNotice = false,
  onAuthenticated,
}: LoginPageProps) {
  const [ownerConfigured, setOwnerConfigured] = useState(configured);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>();
  const [errorTone, setErrorTone] = useState<'credentials' | 'rate_limit' | 'general'>('general');

  const usernameInputRef = useRef<HTMLInputElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOwnerConfigured(configured);
  }, [configured]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const trimmedUsername = username.trim();
    if (!trimmedUsername || !password) {
      setErrorTone('credentials');
      setErrorMessage('Enter both your owner username and password.');
      usernameInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setErrorMessage(undefined);

    try {
      const session = await loginOwner({
        username: trimmedUsername,
        password,
      });
      onAuthenticated(session);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 503 || error.code === 'auth_unconfigured') {
          setOwnerConfigured(false);
          setErrorTone('general');
          setErrorMessage(
            'Owner account is not configured yet. Run pnpm auth:set-owner on the Hub host first.',
          );
        } else if (error.status === 429 || error.code === 'rate_limited') {
          setErrorTone('rate_limit');
          setErrorMessage(
            'Too many failed login attempts from this address. Wait 15 minutes before trying again.',
          );
        } else if (error.status === 401 || error.code === 'invalid_credentials') {
          setErrorTone('credentials');
          setErrorMessage('Invalid username or password.');
        } else {
          setErrorTone('general');
          setErrorMessage(error.message);
        }
      } else {
        setErrorTone('general');
        setErrorMessage('Unable to reach the Sonoran Hub API. Check your connection and retry.');
      }
      requestAnimationFrame(() => {
        alertRef.current?.focus();
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-shell">
      <main className="login-card">
        <div className="login-brand">
          <img alt="" aria-hidden="true" height={44} src="/icons/icon.svg" width={44} />
          <div>
            <p className="eyebrow">Sonoran Solutions</p>
            <h1>Sign in to Sonoran Hub</h1>
          </div>
        </div>

        <p className="login-subtitle">
          Private development control plane. Authenticate with your owner credentials to continue.
        </p>

        {!ownerConfigured ? (
          <div className="setup-banner" role="region" aria-label="Owner account setup required">
            <strong>Owner account not configured</strong>
            <p>
              Initialize the owner account on your Hub server before signing in:
              <code>pnpm auth:set-owner</code>
            </p>
          </div>
        ) : null}

        {sessionExpiredNotice && !errorMessage ? (
          <div className="form-status" role="status">
            Your session expired or was signed out. Sign in again to continue.
          </div>
        ) : null}

        {errorMessage ? (
          <div
            aria-live="assertive"
            className={errorTone === 'rate_limit' ? 'form-alert form-alert-warning' : 'form-alert'}
            id="login-error-message"
            ref={alertRef}
            role="alert"
            tabIndex={-1}
          >
            <strong>
              {errorTone === 'rate_limit'
                ? 'Sign-in temporarily locked'
                : errorTone === 'credentials'
                  ? 'Authentication failed'
                  : 'Sign-in error'}
            </strong>
            <span>{errorMessage}</span>
          </div>
        ) : null}

        <form
          action="/api/auth/login"
          aria-describedby={errorMessage ? 'login-error-message' : undefined}
          className="form-stack"
          method="post"
          noValidate
          onSubmit={(event) => void handleSubmit(event)}
        >
          <div className="form-field">
            <label htmlFor="login-username">Username</label>
            <input
              aria-describedby={errorMessage ? 'login-error-message' : undefined}
              aria-invalid={errorMessage && errorTone === 'credentials' ? 'true' : undefined}
              autoCapitalize="none"
              autoComplete="username"
              autoCorrect="off"
              enterKeyHint="next"
              id="login-username"
              maxLength={64}
              name="username"
              onChange={(event) => {
                setUsername(event.target.value);
                if (errorMessage) setErrorMessage(undefined);
              }}
              ref={usernameInputRef}
              required
              spellCheck={false}
              type="text"
              value={username}
            />
          </div>

          <div className="form-field">
            <div className="form-label-row">
              <label htmlFor="login-password">Password</label>
              <button
                aria-describedby="login-password-toggle-note"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                className="password-toggle"
                onClick={() => setShowPassword((current) => !current)}
                type="button"
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
              <span className="visually-hidden" id="login-password-toggle-note">
                Displays your password as plain text on the screen when pressed.
              </span>
            </div>
            <input
              aria-describedby={errorMessage ? 'login-error-message' : undefined}
              aria-invalid={errorMessage && errorTone === 'credentials' ? 'true' : undefined}
              autoComplete="current-password"
              enterKeyHint="done"
              id="login-password"
              maxLength={1024}
              name="password"
              onChange={(event) => {
                setPassword(event.target.value);
                if (errorMessage) setErrorMessage(undefined);
              }}
              required
              type={showPassword ? 'text' : 'password'}
              value={password}
            />
          </div>

          <button className="button button-primary" disabled={submitting} type="submit">
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </main>
    </div>
  );
}
