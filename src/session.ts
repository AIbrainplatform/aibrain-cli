import { mkdir, open, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { ConfigStore } from './config.ts';
import type { CliContext } from './context.ts';
import type { CredentialVault, StoredCredential } from './credentials/vault.ts';
import { authError, CliError, ExitCode, usageError } from './errors.ts';
import { OAuthEndpointError, refreshTokens } from './oauth/token.ts';

export const PAT_PREFIX = 'aib_pat_';
const REFRESH_SKEW_MS = 60_000;

export type AuthSource = 'pat' | 'oauth';

export type AuthSession = {
  source: AuthSource;
  apiUrl: string;
  /** Workspace the credential is known to be bound to (OAuth login discovery), if any. */
  boundWorkspaceId: string | undefined;
  /** Current stored OAuth credential (undefined for PATs). */
  credential: StoredCredential | undefined;
  getAccessToken(): Promise<string>;
  /** Refreshes an OAuth access token (single attempt; rotation is persisted before use). */
  forceRefresh(): Promise<string>;
};

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cross-process mutex so two concurrent CLI calls never present the same refresh token twice. */
async function withRefreshLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, 'refresh.lock');
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const age = await stat(lockPath).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0,
      );
      if (age > 30_000) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        throw new CliError(
          ExitCode.error,
          'refresh_lock_timeout',
          'Another aibrain process is refreshing the login; try again.',
        );
      }
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

export async function openSession(
  ctx: CliContext,
  deps: { apiUrl: string; config: ConfigStore; vault: CredentialVault },
): Promise<AuthSession> {
  const { apiUrl, config, vault } = deps;
  const envToken = ctx.env.AIBRAIN_TOKEN?.trim();
  if (envToken) {
    if (!envToken.startsWith(PAT_PREFIX)) {
      throw usageError(
        'AIBRAIN_TOKEN must be a workspace-bound personal access token (aib_pat_...).',
        'OAuth tokens are managed by `aibrain login` and are never read from the environment.',
      );
    }
    return {
      source: 'pat',
      apiUrl,
      boundWorkspaceId: undefined,
      credential: undefined,
      getAccessToken: async () => envToken,
      forceRefresh: async () => {
        throw authError(
          'pat_rejected',
          'The AIBRAIN_TOKEN personal access token was rejected by the server.',
          'Create a new workspace PAT in AI Brain settings and export it as AIBRAIN_TOKEN.',
        );
      },
    };
  }

  let credential = await vault.load(apiUrl);
  if (!credential) {
    throw authError('not_logged_in', `Not logged in to ${apiUrl}.`);
  }

  const refresh = async (force: boolean): Promise<string> => {
    return withRefreshLock(config.dir, async () => {
      // A peer process may have rotated the token while we waited for the lock.
      const latest = await vault.load(apiUrl);
      if (!latest) {
        throw authError('not_logged_in', `Not logged in to ${apiUrl}.`);
      }
      const fresh = latest.accessExpiresAt - ctx.now() > REFRESH_SKEW_MS;
      const peerRotated = latest.refreshToken !== credential?.refreshToken;
      if (fresh && (peerRotated || !force)) {
        credential = latest;
        return latest.accessToken;
      }
      const current = latest;
      try {
        const tokens = await refreshTokens(ctx.fetch, current.tokenEndpoint, {
          refreshToken: current.refreshToken,
          clientId: current.clientId,
          resource: current.resource,
        });
        const next: StoredCredential = {
          ...current,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          accessExpiresAt: ctx.now() + tokens.expiresIn * 1000,
          scopes: tokens.scopes.length > 0 ? tokens.scopes : current.scopes,
          obtainedAt: ctx.now(),
        };
        // Persist the rotated refresh token BEFORE using the new access token. The old refresh token
        // is now dead server-side; it must never be presented again.
        credential = next;
        await vault.update(apiUrl, next);
        return next.accessToken;
      } catch (error) {
        if (error instanceof OAuthEndpointError) {
          if (error.error === 'access_denied' || error.status === 403) {
            throw new CliError(ExitCode.policyDenied, 'external_access_denied', error.message, {
              hint: 'An owner or admin must re-enable CLI access in the workspace external-access settings.',
            });
          }
          // invalid_grant: rotated, reuse-detected, revoked or expired. Never retry this token.
          await vault.clear(apiUrl);
          throw authError('session_expired', `Your login is no longer valid (${error.message}).`);
        }
        throw error;
      }
    });
  };

  return {
    source: 'oauth',
    apiUrl,
    boundWorkspaceId: credential.workspaceId,
    get credential() {
      return credential;
    },
    getAccessToken: async () => {
      if (credential && credential.accessExpiresAt - ctx.now() > REFRESH_SKEW_MS) {
        return credential.accessToken;
      }
      return refresh(false);
    },
    forceRefresh: () => refresh(true),
  };
}
