import { AuthService, SESSION_COOKIE_NAME, hashPassword, type AuthServiceOptions } from './auth.js';
import { InMemoryAuthStore } from './authStore.js';

export const DEFAULT_TEST_OWNER_USERNAME = 'owner';
export const DEFAULT_TEST_OWNER_PASSWORD = 'sonoran-test-owner-password-123';

let cachedDefaultPasswordHash: Promise<string> | undefined;

function getDefaultPasswordHash(): Promise<string> {
  if (!cachedDefaultPasswordHash) {
    cachedDefaultPasswordHash = hashPassword(DEFAULT_TEST_OWNER_PASSWORD);
  }
  return cachedDefaultPasswordHash;
}

export interface AuthenticatedTestContext {
  readonly authService: AuthService;
  readonly cookie: string;
  readonly sessionId: string;
  readonly username: string;
  readonly password: string;
}

export async function createAuthenticatedTestContext(
  options: {
    readonly username?: string;
    readonly password?: string;
    readonly userAgent?: string;
    readonly authServiceOptions?: AuthServiceOptions;
  } = {},
): Promise<AuthenticatedTestContext> {
  const username = options.username ?? DEFAULT_TEST_OWNER_USERNAME;
  const password = options.password ?? DEFAULT_TEST_OWNER_PASSWORD;
  const passwordHash =
    password === DEFAULT_TEST_OWNER_PASSWORD
      ? await getDefaultPasswordHash()
      : await hashPassword(password);

  const authService = new AuthService({
    store: new InMemoryAuthStore(),
    ...options.authServiceOptions,
  });

  const account = await authService.ensureOwnerAccount({ username, passwordHash });
  const { session, token } = await authService.createSessionForAccount(
    account.id,
    options.userAgent ?? 'vitest-client',
  );

  return {
    authService,
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    sessionId: session.id,
    username,
    password,
  };
}
