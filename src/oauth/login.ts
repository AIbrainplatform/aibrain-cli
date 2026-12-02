import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CliContext } from '../context.ts';
import { CliError, ExitCode } from '../errors.ts';
import { assertSecureEndpoint, type DiscoveredServer } from './discovery.ts';
import { createPkce, randomState } from './pkce.ts';
import {
  exchangeCode,
  exchangeDeviceCode,
  OAuthEndpointError,
  type TokenResponse,
} from './token.ts';

/** Registered once per API; RFC 8252 §7.3 lets the AS ignore the port at authorization time. */
export const REGISTERED_REDIRECT_URI = 'http://127.0.0.1/callback';
export const CLIENT_NAME = 'aibrain CLI';

export async function registerClient(
  fetchFn: typeof fetch,
  registrationEndpoint: string,
  version: string,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchFn(registrationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [REGISTERED_REDIRECT_URI],
        token_endpoint_auth_method: 'none',
        grant_types: [
          'authorization_code',
          'refresh_token',
          'urn:ietf:params:oauth:grant-type:device_code',
        ],
        response_types: ['code'],
        software_id: `aibrain-cli/${version}`,
      }),
    });
  } catch (error) {
    throw new CliError(
      ExitCode.error,
      'network_error',
      `Could not reach ${registrationEndpoint}: ${(error as Error).message}`,
    );
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof body.client_id !== 'string') {
    throw new CliError(
      ExitCode.error,
      'oauth_registration_failed',
      `Dynamic client registration failed (HTTP ${response.status}${typeof body.error === 'string' ? `, ${body.error}` : ''}).`,
      { hint: typeof body.error_description === 'string' ? body.error_description : undefined },
    );
  }
  return body.client_id;
}

export function buildAuthorizeUrl(
  server: DiscoveredServer,
  input: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    scope?: string | undefined;
  },
): string {
  const url = new URL(server.metadata.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', server.resource);
  if (input.scope) {
    url.searchParams.set('scope', input.scope);
  }
  return url.toString();
}

export type PreflightResult =
  | { ok: true }
  | { ok: false; status: number; error: string; description: string };

/**
 * The AS answers an invalid client / redirect URI with a 400 JSON body and never redirects. Check
 * that before sending a human to a browser tab that would just show JSON.
 */
export async function preflightAuthorize(
  fetchFn: typeof fetch,
  authorizeUrl: string,
): Promise<PreflightResult> {
  let response: Response;
  try {
    response = await fetchFn(authorizeUrl, { redirect: 'manual' });
  } catch (error) {
    throw new CliError(
      ExitCode.error,
      'network_error',
      `Could not reach the authorization endpoint: ${(error as Error).message}`,
    );
  }
  if (response.status >= 300 && response.status < 400) {
    // The AS redirects to the web consent page, or back to the client with an OAuth error.
    const location = response.headers.get('location');
    if (location) {
      try {
        const target = new URL(location, authorizeUrl);
        const error = target.searchParams.get('error');
        if (error && target.pathname.endsWith('/callback')) {
          return {
            ok: false,
            status: 400,
            error,
            description: target.searchParams.get('error_description') ?? error,
          };
        }
      } catch {
        // Fall through to ok.
      }
    }
    return { ok: true };
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    ok: false,
    status: response.status,
    error: typeof body.error === 'string' ? body.error : 'authorize_failed',
    description:
      typeof body.error_description === 'string'
        ? body.error_description
        : `HTTP ${response.status}`,
  };
}

type CallbackParams = {
  code?: string | undefined;
  state?: string | undefined;
  iss?: string | undefined;
  error?: string | undefined;
  errorDescription?: string | undefined;
};

const SUCCESS_HTML =
  '<!doctype html><meta charset="utf-8"><title>AI Brain</title><body style="font-family:system-ui;margin:3rem"><h1>You are signed in to the aibrain CLI</h1><p>You can close this tab and return to your terminal.</p></body>';
const FAILURE_HTML =
  '<!doctype html><meta charset="utf-8"><title>AI Brain</title><body style="font-family:system-ui;margin:3rem"><h1>Sign-in did not complete</h1><p>Return to your terminal for details.</p></body>';

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export type LoopbackListener = {
  redirectUri: string;
  callback: Promise<CallbackParams>;
  close: () => void;
};

/** Binds 127.0.0.1 on a random free port and resolves with the first `/callback` request. */
export async function startLoopbackListener(): Promise<LoopbackListener> {
  let resolveCallback!: (params: CallbackParams) => void;
  const callback = new Promise<CallbackParams>((resolve) => {
    resolveCallback = resolve;
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    const params: CallbackParams = {
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      iss: url.searchParams.get('iss') ?? undefined,
      error: url.searchParams.get('error') ?? undefined,
      errorDescription: url.searchParams.get('error_description') ?? undefined,
    };
    res
      .writeHead(params.code && !params.error ? 200 : 400, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      .end(params.code && !params.error ? SUCCESS_HTML : FAILURE_HTML);
    resolveCallback(params);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    callback,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Parses a pasted redirect URL (`http://127.0.0.1:1234/callback?code=..&state=..`) or a bare code. */
export function parsePastedCallback(input: string): CallbackParams {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return {};
  }
  try {
    const url = new URL(trimmed);
    return {
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      iss: url.searchParams.get('iss') ?? undefined,
      error: url.searchParams.get('error') ?? undefined,
      errorDescription: url.searchParams.get('error_description') ?? undefined,
    };
  } catch {
    return { code: trimmed };
  }
}

export type LoginInput = {
  server: DiscoveredServer;
  clientId: string;
  scope?: string | undefined;
  noBrowser: boolean;
  timeoutMs: number;
  /** Human progress goes to stderr so stdout stays clean for `--json`. */
  log: (line: string) => void;
};

export type LoginOutcome = { tokens: TokenResponse; redirectUri: string };

export async function performAuthorizationCodeLogin(
  ctx: CliContext,
  input: LoginInput,
): Promise<LoginOutcome> {
  const pkce = createPkce();
  const state = randomState();
  const listener = await startLoopbackListener();
  try {
    const authorizeUrl = buildAuthorizeUrl(input.server, {
      clientId: input.clientId,
      redirectUri: listener.redirectUri,
      state,
      challenge: pkce.challenge,
      scope: input.scope,
    });

    const preflight = await preflightAuthorize(ctx.fetch, authorizeUrl);
    if (!preflight.ok) {
      throw new CliError(
        ExitCode.error,
        `oauth_${preflight.error}`,
        `Authorization request rejected: ${preflight.description}`,
        {
          details: { error: preflight.error, status: preflight.status },
        },
      );
    }

    let opened = false;
    if (!input.noBrowser) {
      opened = await ctx.openBrowser(authorizeUrl).catch(() => false);
    }
    if (opened) {
      input.log(
        'Opened your browser to sign in. Waiting for the approval to finish (Ctrl+C to cancel)...',
      );
    } else {
      input.log('Open this URL in a browser to sign in and approve access:');
      input.log(`\n  ${authorizeUrl}\n`);
      input.log(
        `The browser will redirect to ${listener.redirectUri}. If this terminal is on another machine than that browser, ` +
          'copy the full redirected URL (or just its `code` value) and paste it below.',
      );
      if (!input.noBrowser && input.server.metadata.device_authorization_endpoint) {
        input.log(
          'Tip: over SSH or on a headless host, you can run `aibrain login --device` instead.',
        );
      }
    }

    const racers: Promise<CallbackParams>[] = [listener.callback];
    let timer: NodeJS.Timeout | undefined;
    racers.push(
      new Promise<CallbackParams>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new CliError(
                ExitCode.error,
                'login_timeout',
                'Timed out waiting for the browser sign-in to finish.',
                {
                  hint: 'Run `aibrain login` again; use --no-browser on a machine without a browser, or --timeout <seconds>.',
                },
              ),
            ),
          input.timeoutMs,
        );
      }),
    );
    if (!opened && ctx.stdinIsTTY) {
      racers.push(
        (async () => {
          for (;;) {
            const line = await ctx.readLine('Redirected URL or code: ');
            if (line === undefined) {
              return new Promise<CallbackParams>(() => undefined);
            }
            const parsed = parsePastedCallback(line);
            if (parsed.code || parsed.error) {
              return parsed;
            }
          }
        })(),
      );
    }
    let params: CallbackParams;
    try {
      params = await Promise.race(racers);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }

    if (params.error) {
      throw new CliError(
        ExitCode.auth,
        `oauth_${params.error}`,
        `Sign-in was not approved: ${params.errorDescription ?? params.error}`,
        {
          hint: 'Check the workspace external-access policy in AI Brain settings, then retry.',
        },
      );
    }
    if (!params.code) {
      throw new CliError(
        ExitCode.auth,
        'oauth_no_code',
        'The sign-in response did not include an authorization code.',
      );
    }
    // A pasted bare code has no state; PKCE still binds it to this process. A URL must match.
    if (params.state !== undefined && !safeEqual(params.state, state)) {
      throw new CliError(
        ExitCode.auth,
        'oauth_state_mismatch',
        'The sign-in response had the wrong `state`; aborting.',
        {
          hint: 'This can indicate a stale browser tab or an attempted CSRF. Run `aibrain login` again.',
        },
      );
    }
    if (
      params.iss !== undefined &&
      params.iss.replace(/\/+$/, '') !== input.server.metadata.issuer.replace(/\/+$/, '')
    ) {
      throw new CliError(
        ExitCode.auth,
        'oauth_issuer_mismatch',
        'The sign-in response came from an unexpected issuer; aborting.',
      );
    }

    try {
      const tokens = await exchangeCode(ctx.fetch, input.server.metadata.token_endpoint, {
        code: params.code,
        redirectUri: listener.redirectUri,
        clientId: input.clientId,
        verifier: pkce.verifier,
        resource: input.server.resource,
      });
      return { tokens, redirectUri: listener.redirectUri };
    } catch (error) {
      if (error instanceof OAuthEndpointError) {
        throw new CliError(
          error.error === 'access_denied' ? ExitCode.policyDenied : ExitCode.auth,
          `oauth_${error.error}`,
          `Token exchange failed: ${error.message}`,
          { hint: 'Run `aibrain login` again.' },
        );
      }
      throw error;
    }
  } finally {
    listener.close();
  }
}

export type DeviceAuthorizationChallenge = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | undefined;
  expiresIn: number;
  interval: number;
};

export async function requestDeviceAuthorization(
  fetchFn: typeof fetch,
  endpoint: string,
  input: { clientId: string; scope?: string | undefined; resource: string },
): Promise<DeviceAuthorizationChallenge> {
  const form = new URLSearchParams();
  form.set('client_id', input.clientId);
  form.set('resource', input.resource);
  if (input.scope) {
    form.set('scope', input.scope);
  }
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form,
    });
  } catch (error) {
    throw new CliError(
      ExitCode.error,
      'network_error',
      `Could not reach ${endpoint}: ${(error as Error).message}`,
    );
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const err = typeof body.error === 'string' ? body.error : 'device_authorization_failed';
    const desc =
      typeof body.error_description === 'string'
        ? body.error_description
        : `HTTP ${response.status}`;
    throw new CliError(ExitCode.error, `oauth_${err}`, `Device login failed: ${desc}`);
  }
  if (
    typeof body.device_code !== 'string' ||
    typeof body.user_code !== 'string' ||
    typeof body.expires_in !== 'number'
  ) {
    throw new CliError(
      ExitCode.error,
      'oauth_device_invalid',
      'Device authorization response is missing required fields.',
    );
  }
  const verificationUri = assertSecureEndpoint('verification_uri', body.verification_uri);
  const verificationUriComplete =
    body.verification_uri_complete !== undefined
      ? assertSecureEndpoint('verification_uri_complete', body.verification_uri_complete)
      : undefined;
  const interval = typeof body.interval === 'number' && body.interval >= 1 ? body.interval : 5;
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri,
    verificationUriComplete,
    expiresIn: body.expires_in,
    interval,
  };
}

export type DeviceLoginInput = {
  server: DiscoveredServer;
  clientId: string;
  scope?: string | undefined;
  timeoutMs: number;
  log: (line: string) => void;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function performDeviceCodeLogin(
  ctx: CliContext,
  input: DeviceLoginInput,
): Promise<{ tokens: TokenResponse }> {
  const endpoint = input.server.metadata.device_authorization_endpoint;
  if (!endpoint) {
    throw new CliError(
      ExitCode.error,
      'oauth_device_unsupported',
      'This AI Brain server does not advertise RFC 8628 device authorization.',
      {
        hint: 'Use `aibrain login --no-browser`, or set AIBRAIN_TOKEN to a workspace PAT.',
      },
    );
  }
  const auth = await requestDeviceAuthorization(ctx.fetch, endpoint, {
    clientId: input.clientId,
    scope: input.scope,
    resource: input.server.resource,
  });

  input.log('Open this URL in any browser to verify and authorize this terminal:');
  input.log(`\n  ${auth.verificationUri}\n`);
  input.log(`Verification code: ${auth.userCode}`);
  if (auth.verificationUriComplete) {
    input.log(`Direct link:       ${auth.verificationUriComplete}`);
  }
  input.log('Waiting for authorization in your browser (Ctrl+C to cancel)...');

  const sleep = ctx.sleep ?? defaultSleep;
  const maxMs = Math.min(input.timeoutMs, auth.expiresIn * 1000);
  const deadline = ctx.now() + maxMs;
  let intervalSeconds = auth.interval;

  for (;;) {
    const remaining = deadline - ctx.now();
    if (remaining <= 0) {
      throw new CliError(
        ExitCode.error,
        'login_timeout',
        'Timed out waiting for device sign-in to complete.',
        {
          hint: 'Run `aibrain login --device` again and confirm the code before it expires.',
        },
      );
    }
    await sleep(Math.min(intervalSeconds * 1000, remaining));
    try {
      const tokens = await exchangeDeviceCode(ctx.fetch, input.server.metadata.token_endpoint, {
        deviceCode: auth.deviceCode,
        clientId: input.clientId,
        resource: input.server.resource,
      });
      return { tokens };
    } catch (error) {
      if (!(error instanceof OAuthEndpointError)) {
        throw error;
      }
      if (error.error === 'authorization_pending') {
        continue;
      }
      if (error.error === 'slow_down') {
        intervalSeconds += 5;
        continue;
      }
      if (error.error === 'expired_token') {
        throw new CliError(
          ExitCode.auth,
          'oauth_expired_token',
          'The verification code expired before sign-in finished.',
          { hint: 'Run `aibrain login --device` again to start a new code.' },
        );
      }
      if (error.error === 'access_denied') {
        throw new CliError(
          ExitCode.policyDenied,
          'oauth_access_denied',
          `Sign-in was denied: ${error.message}`,
          {
            hint: 'Check the workspace external-access policy in AI Brain settings, then retry.',
          },
        );
      }
      if (error.error === 'invalid_client') {
        throw new CliError(
          ExitCode.error,
          'oauth_invalid_client',
          `Client registration was rejected: ${error.message}`,
        );
      }
      throw new CliError(
        ExitCode.auth,
        `oauth_${error.error}`,
        `Device sign-in failed: ${error.message}`,
        { hint: 'Run `aibrain login --device` again.' },
      );
    }
  }
}
