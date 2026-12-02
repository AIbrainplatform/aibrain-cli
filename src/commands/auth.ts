import type { CliContext } from '../context.ts';
import { INSECURE_WARNING, type StoredCredential } from '../credentials/vault.ts';
import { CliError, ExitCode, usageError } from '../errors.ts';
import { MeshClient } from '../http.ts';
import { discoverServer } from '../oauth/discovery.ts';
import {
  performAuthorizationCodeLogin,
  performDeviceCodeLogin,
  registerClient,
} from '../oauth/login.ts';
import { revokeToken } from '../oauth/token.ts';
import { openSession } from '../session.ts';
import { discoverBoundWorkspace, type MeWorkspaces } from '../workspace.ts';
import { P } from './mapping.ts';
import { isUuid, parseIntOpt } from './shared.ts';
import { boolOpt, type CommandSpec, stringOpt } from './types.ts';

const DEFAULT_LOGIN_TIMEOUT_S = 300;

function isHeadlessOrSsh(ctx: CliContext): boolean {
  return Boolean(
    ctx.env.SSH_CONNECTION || ctx.env.SSH_CLIENT || ctx.env.SSH_TTY || !ctx.stdinIsTTY,
  );
}

function normalizeScope(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const scopes = [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
  if (scopes.length === 0) {
    throw usageError('--scope must list at least one scope.');
  }
  const unknown = scopes.filter((scope) => !scope.startsWith('ext:'));
  if (unknown.length > 0) {
    throw usageError(`Unsupported scope: ${unknown.join(' ')}. External scopes start with "ext:".`);
  }
  return scopes.join(' ');
}

export const loginCommand: CommandSpec = {
  path: ['login'],
  summary: 'Sign in with OAuth 2.1 (browser PKCE or --device) and store tokens in the OS keychain.',
  usage:
    'login [--api-url url] [--device | --no-browser] [--insecure-storage] [--scope "ext:read ..."]',
  layer: 0,
  auth: 'none',
  options: {
    device: {
      type: 'boolean',
      description:
        'Use RFC 8628 device-code flow (prints a URL and short code for SSH or headless hosts).',
    },
    'no-browser': {
      type: 'boolean',
      description:
        'Print the sign-in URL instead of opening a browser; paste the redirected URL or code if prompted.',
    },
    'insecure-storage': {
      type: 'boolean',
      description:
        'Store tokens in a 0600 plaintext file (loud warning). Only for machines without an OS keychain.',
    },
    scope: {
      type: 'string',
      valueName: 'scopes',
      description:
        'Space separated ext:* scopes (default: ext:read ext:propose ext:agents ext:assistant).',
    },
    timeout: {
      type: 'string',
      valueName: 'seconds',
      description: `Seconds to wait for sign-in (default ${DEFAULT_LOGIN_TIMEOUT_S}).`,
    },
  },
  examples: [
    'aibrain login',
    'aibrain login --device',
    'aibrain login --api-url http://127.0.0.1:3107',
    'aibrain login --no-browser',
  ],
  details:
    'Each login binds the credential to ONE workspace, chosen on the consent screen; log in again to use another. On SSH or headless hosts use `--device` (or set AIBRAIN_TOKEN to a workspace PAT). Tokens are never printed.',
  run: async (env) => {
    const { ctx, config, vault, apiUrl } = env;
    const useDevice = boolOpt(env.args, 'device');
    const noBrowser = boolOpt(env.args, 'no-browser');
    if (useDevice && noBrowser) {
      throw usageError('--device and --no-browser cannot be used together.');
    }
    const scope = normalizeScope(stringOpt(env.args, 'scope'));
    const insecure =
      boolOpt(env.args, 'insecure-storage') || ctx.env.AIBRAIN_INSECURE_STORAGE === '1';
    const timeoutS =
      parseIntOpt(stringOpt(env.args, 'timeout'), '--timeout', { min: 5, max: 3600 }) ??
      DEFAULT_LOGIN_TIMEOUT_S;
    const timeoutMs = ctx.loginTimeoutMs ?? timeoutS * 1000;
    const workspaceFlag = stringOpt(env.args, 'workspace');
    if (workspaceFlag && !isUuid(workspaceFlag)) {
      throw usageError(`--workspace must be a UUID (got "${workspaceFlag}").`);
    }

    env.log(`Signing in to ${apiUrl} ...`);
    const server = await discoverServer(ctx.fetch, apiUrl);
    if (
      !useDevice &&
      !noBrowser &&
      server.metadata.device_authorization_endpoint &&
      isHeadlessOrSsh(ctx)
    ) {
      env.log(
        'Tip: detected SSH or a non-interactive terminal; use `aibrain login --device` to authorize from any browser.',
      );
    }

    const profile = (await config.read()).profiles[apiUrl];
    let clientId = profile?.clientId;
    let cachedClient = clientId !== undefined;
    if (!clientId) {
      clientId = await registerClient(
        ctx.fetch,
        server.metadata.registration_endpoint,
        ctx.version,
      );
      await config.updateProfile(apiUrl, { clientId }, true);
      cachedClient = false;
    }

    const attempt = (id: string) =>
      useDevice
        ? performDeviceCodeLogin(ctx, {
            server,
            clientId: id,
            scope,
            timeoutMs,
            log: env.log,
          })
        : performAuthorizationCodeLogin(ctx, {
            server,
            clientId: id,
            scope,
            noBrowser,
            timeoutMs,
            log: env.log,
          });
    let outcome: Awaited<ReturnType<typeof attempt>>;
    try {
      outcome = await attempt(clientId);
    } catch (error) {
      // A cached registration the server forgot (fresh database, rotated environment): register again.
      if (error instanceof CliError && error.code === 'oauth_invalid_client' && cachedClient) {
        env.log(
          'The saved client registration is no longer known to the server; registering again.',
        );
        clientId = await registerClient(
          ctx.fetch,
          server.metadata.registration_endpoint,
          ctx.version,
        );
        await config.updateProfile(apiUrl, { clientId }, true);
        outcome = await attempt(clientId);
      } else {
        throw error;
      }
    }

    const { tokens } = outcome;
    const credential: StoredCredential = {
      v: 1,
      apiUrl,
      issuer: server.metadata.issuer,
      resource: tokens.resource ?? server.resource,
      clientId,
      tokenEndpoint: server.metadata.token_endpoint,
      revocationEndpoint: server.metadata.revocation_endpoint,
      accessToken: tokens.accessToken,
      accessExpiresAt: ctx.now() + tokens.expiresIn * 1000,
      refreshToken: tokens.refreshToken,
      scopes: tokens.scopes,
      ...(workspaceFlag ? { workspaceId: workspaceFlag } : {}),
      obtainedAt: ctx.now(),
    };
    const stored = await vault.save(apiUrl, credential, { insecure });
    if (stored.storage === 'insecure-file') {
      env.log(INSECURE_WARNING);
    }
    await config.updateProfile(apiUrl, { clientId }, true);

    // Name the bound workspace so later commands need no flags.
    let workspaceId = workspaceFlag;
    let discoveryNote: string | undefined;
    if (!workspaceId) {
      try {
        const session = await openSession(ctx, { apiUrl, config, vault });
        workspaceId = await discoverBoundWorkspace(new MeshClient(ctx, session));
        await vault.update(apiUrl, { ...credential, workspaceId });
      } catch (error) {
        discoveryNote =
          error instanceof CliError
            ? `Signed in, but the bound workspace could not be determined: ${error.message}`
            : 'Signed in, but the bound workspace could not be determined.';
        env.log(discoveryNote);
      }
    }
    if (workspaceId) {
      await config.updateProfile(apiUrl, { workspaceId });
    }

    const data = {
      loggedIn: true,
      apiUrl,
      issuer: credential.issuer,
      resource: credential.resource,
      workspaceId: workspaceId ?? null,
      scopes: credential.scopes,
      accessExpiresAt: new Date(credential.accessExpiresAt).toISOString(),
      storage: { kind: stored.storeKind, secure: stored.storage === 'keychain' },
      clientId,
      ...(discoveryNote ? { warning: discoveryNote } : {}),
    };
    return {
      data,
      ...(workspaceId ? { workspaceId } : {}),
      text: `Logged in to ${apiUrl}${workspaceId ? ` (workspace ${workspaceId})` : ''}.\nScopes: ${credential.scopes.join(' ') || '(none reported)'}\nStorage: ${stored.storeKind}${stored.storage === 'insecure-file' ? ' (INSECURE plaintext file)' : ''}`,
    };
  },
};

export const logoutCommand: CommandSpec = {
  path: ['logout'],
  summary: 'Revoke the grant on the server and delete local credentials.',
  usage: 'logout',
  layer: 0,
  auth: 'none',
  options: {},
  examples: ['aibrain logout'],
  details:
    'Revokes the refresh token (which revokes the whole OAuth grant, RFC 7009), then deletes the stored credential. If the server is unreachable the local credential is still deleted and the result says `revoked: false`; revoke the connection in AI Brain settings to be sure.',
  run: async (env) => {
    const { ctx, vault, apiUrl, config } = env;
    const credential = await vault.load(apiUrl);
    if (!credential) {
      const envNote = ctx.env.AIBRAIN_TOKEN
        ? ' AIBRAIN_TOKEN is set in the environment; unset it to stop using that PAT.'
        : '';
      return {
        data: { loggedIn: false, revoked: false, removedLocal: false, apiUrl },
        text: `Not logged in to ${apiUrl}.${envNote}`,
      };
    }
    const revoked = await revokeToken(ctx.fetch, credential.revocationEndpoint, {
      token: credential.refreshToken,
      clientId: credential.clientId,
    });
    await vault.clear(apiUrl);
    await config.updateProfile(apiUrl, { workspaceId: undefined });
    const text = revoked
      ? `Logged out of ${apiUrl}; the grant was revoked.`
      : `Logged out locally, but the server could not be reached to revoke the grant. Revoke the connection in AI Brain settings.`;
    return { data: { loggedIn: false, revoked, removedLocal: true, apiUrl }, text };
  },
};

export const whoamiCommand: CommandSpec = {
  path: ['whoami'],
  summary: 'Show who you are signed in as: workspace, scopes, token expiry, policy mode.',
  usage: 'whoami [--online]   (alias: status)',
  layer: 0,
  auth: 'optional',
  options: {
    online: {
      type: 'boolean',
      description:
        'Also ask the server (membership, workspace state, external policy mode when readable).',
    },
  },
  examples: ['aibrain whoami --json', 'aibrain status --online'],
  details:
    'Offline by default: reads local state only. Exit 3 when not logged in. The policy mode is only reported with --online and only when the credential may read it; otherwise `policy.readable` is false.',
  run: async (env) => {
    const { ctx, apiUrl, vault, config } = env;
    const patEnv = ctx.env.AIBRAIN_TOKEN?.trim();
    const credential = await vault.load(apiUrl);
    if (!patEnv && !credential) {
      throw new CliError(ExitCode.auth, 'not_logged_in', `Not logged in to ${apiUrl}.`, {
        hint: 'Run `aibrain login` (interactive) or set AIBRAIN_TOKEN (headless PAT).',
      });
    }
    const profile = (await config.read()).profiles[apiUrl];
    const vaultStatus = await vault.status(apiUrl);
    const source = patEnv ? 'pat' : 'oauth';
    const base: Record<string, unknown> = {
      loggedIn: true,
      source,
      apiUrl,
      workspaceId:
        (source === 'oauth' ? (credential?.workspaceId ?? profile?.workspaceId) : undefined) ??
        null,
      scopes: source === 'oauth' ? (credential?.scopes ?? []) : null,
      accessExpiresAt:
        source === 'oauth' && credential
          ? new Date(credential.accessExpiresAt).toISOString()
          : null,
      refreshable: source === 'oauth',
      storage:
        source === 'oauth'
          ? { kind: vaultStatus.storeKind, secure: vaultStatus.secure }
          : { kind: 'env', secure: true },
      policy: { readable: false, mode: null },
    };
    if (boolOpt(env.args, 'online') && env.client) {
      const me = await env.client.call<MeWorkspaces>(P.meWorkspaces.path, {});
      const workspaceId = await env.resolveWorkspace();
      base.workspaceId = workspaceId;
      base.principalId = me.principalId ?? null;
      const membership = me.workspaces.find((w) => w.id === workspaceId);
      if (membership) {
        base.workspace = {
          id: membership.id,
          name: membership.name ?? null,
          role: membership.role ?? null,
          orgState: membership.orgState ?? null,
        };
      }
      try {
        const policy = await env.client.call<{ mode?: string }>('/external-policy/get', {
          workspaceId,
        });
        base.policy = { readable: true, mode: policy?.mode ?? null };
      } catch {
        // Not readable with an external credential (admin surface): report that honestly.
      }
    }
    const lines = [
      `Signed in via ${source === 'pat' ? 'AIBRAIN_TOKEN (workspace PAT)' : 'OAuth'} at ${apiUrl}`,
      `Workspace: ${String(base.workspaceId ?? '(unknown; run a command or `aibrain whoami --online` to discover)')}`,
      ...(source === 'oauth'
        ? [
            `Scopes: ${(base.scopes as string[]).join(' ') || '(none reported)'}`,
            `Access token expires: ${String(base.accessExpiresAt)} (refreshes automatically)`,
            `Storage: ${vaultStatus.storeKind}${vaultStatus.secure ? '' : ' (INSECURE plaintext file)'}`,
          ]
        : []),
      `Policy mode: ${(base.policy as { mode: string | null }).mode ?? 'unknown (not readable with this credential)'}`,
    ];
    const workspaceId = typeof base.workspaceId === 'string' ? base.workspaceId : undefined;
    return { data: base, ...(workspaceId ? { workspaceId } : {}), text: lines.join('\n') };
  },
};

export const statusCommand: CommandSpec = { ...whoamiCommand, path: ['status'] };
