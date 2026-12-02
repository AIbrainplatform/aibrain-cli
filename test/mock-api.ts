import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
export const PAT = 'aib_pat_testtoken';

export type RecordedRequest = {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  json: unknown;
  form: Record<string, string>;
};

export type MeshReply = { status?: number; body: unknown };
export type MeshHandler = (request: RecordedRequest) => MeshReply | Promise<MeshReply>;

type Grant = { id: string; revoked: boolean };

/**
 * In-process stand-in for the AI Brain API: RFC 8414/9728 metadata, RFC 7591 registration, an
 * authorize endpoint that redirects to a "consent page", PKCE-checked token endpoint with
 * single-use refresh rotation and reuse detection, RFC 7009 revocation, and `/v1` mesh routes.
 */
export class MockApi {
  readonly requests: RecordedRequest[] = [];
  readonly clients = new Map<string, { redirectUris: string[] }>();
  readonly mesh = new Map<string, MeshHandler>();
  private readonly codes = new Map<
    string,
    { clientId: string; challenge: string; redirectUri: string; grant: Grant }
  >();
  private readonly deviceCodes = new Map<
    string,
    { clientId: string; userCode: string; grant: Grant; polls: string[] }
  >();
  private readonly pending = new Map<string, URL>();
  private readonly accessTokens = new Map<string, Grant>();
  private readonly refreshTokens = new Map<string, { grant: Grant; used: boolean }>();
  private counter = 0;
  /** Valid token lifetime reported to the CLI (seconds). */
  expiresIn = 1200;
  /** Whether RFC 8628 device authorization is advertised & enabled. */
  deviceAuthorizationSupported = true;
  /** Scripted outcomes returned across device polling attempts before approving. */
  devicePollOutcomes: Array<
    'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied' | 'approve'
  > = ['approve'];
  /** When set, the next authorize request fails like an AS that rejects the request. */
  authorizeError: { status: number; error: string } | undefined;
  /** Refresh requests rejected with this status (tests of 403 / access_denied). */
  refreshFailure: { status: number; error: string } | undefined;
  server!: http.Server;
  origin = '';

  static async start(): Promise<MockApi> {
    const api = new MockApi();
    api.server = http.createServer((req, res) => {
      void api.handle(req, res);
    });
    await new Promise<void>((resolve) => api.server.listen(0, '127.0.0.1', resolve));
    api.origin = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    api.installDefaults();
    return api;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private installDefaults(): void {
    this.mesh.set('/me/workspaces', () => ({
      body: {
        principalId: 'p-1',
        workspaces: [{ id: WORKSPACE_ID, name: 'Acme', role: 'member' }],
      },
    }));
  }

  on(path: string, handler: MeshHandler | MeshReply): void {
    this.mesh.set(path, typeof handler === 'function' ? handler : () => handler);
  }

  meshRequests(path?: string): RecordedRequest[] {
    return this.requests.filter(
      (r) => r.path.startsWith('/v1/') && (path === undefined || r.path === `/v1${path}`),
    );
  }

  tokenRequests(): RecordedRequest[] {
    return this.requests.filter((r) => r.path === '/oauth/token');
  }

  /** The server forgets every registered client (fresh database). */
  forgetClients(): void {
    this.clients.clear();
  }

  /** Access tokens stop working on the server while the CLI still believes they are fresh. */
  invalidateAccessTokens(): void {
    this.accessTokens.clear();
  }

  /** Simulates the user approving the consent page, then the browser hitting the loopback URL. */
  async approve(
    authorizeUrl: string,
    override: { state?: string | null; iss?: string | null } = {},
  ): Promise<Response> {
    return fetch(this.callbackUrl(authorizeUrl, override));
  }

  /** The redirect URL the browser would be sent to after approval (for paste-back tests). */
  callbackUrl(
    authorizeUrl: string,
    override: { state?: string | null; iss?: string | null } = {},
  ): string {
    const url = new URL(authorizeUrl);
    const redirectUri = url.searchParams.get('redirect_uri') as string;
    const clientId = url.searchParams.get('client_id') as string;
    const grant: Grant = { id: `grant-${++this.counter}`, revoked: false };
    const code = `code-${randomUUID()}`;
    this.codes.set(code, {
      clientId,
      challenge: url.searchParams.get('code_challenge') as string,
      redirectUri,
      grant,
    });
    const callback = new URL(redirectUri);
    callback.searchParams.set('code', code);
    const state = override.state === undefined ? url.searchParams.get('state') : override.state;
    if (state !== null) {
      callback.searchParams.set('state', state);
    }
    const iss = override.iss === undefined ? this.origin : override.iss;
    if (iss !== null) {
      callback.searchParams.set('iss', iss);
    }
    return callback.toString();
  }

  deny(authorizeUrl: string): Promise<Response> {
    const url = new URL(authorizeUrl);
    const callback = new URL(url.searchParams.get('redirect_uri') as string);
    callback.searchParams.set('error', 'access_denied');
    callback.searchParams.set('error_description', 'The user denied the request');
    callback.searchParams.set('state', url.searchParams.get('state') as string);
    return fetch(callback);
  }

  private issue(grant: Grant) {
    const access = `aib_oat_${++this.counter}`;
    const refresh = `aib_ort_${++this.counter}`;
    this.accessTokens.set(access, grant);
    this.refreshTokens.set(refresh, { grant, used: false });
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: this.expiresIn,
      scope: 'ext:read ext:propose',
      resource: this.origin,
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', this.origin);
    const contentType = req.headers['content-type'] ?? '';
    let json: unknown;
    let form: Record<string, string> = {};
    if (raw && contentType.includes('json')) {
      json = JSON.parse(raw);
    } else if (raw && contentType.includes('x-www-form-urlencoded')) {
      form = Object.fromEntries(new URLSearchParams(raw));
    }
    const request: RecordedRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      headers: req.headers,
      json,
      form,
    };
    this.requests.push(request);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return send(200, {
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/oauth/authorize`,
        ...(this.deviceAuthorizationSupported
          ? { device_authorization_endpoint: `${this.origin}/oauth/device_authorization` }
          : {}),
        token_endpoint: `${this.origin}/oauth/token`,
        registration_endpoint: `${this.origin}/oauth/register`,
        revocation_endpoint: `${this.origin}/oauth/revoke`,
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: this.deviceAuthorizationSupported
          ? ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code']
          : ['authorization_code', 'refresh_token'],
      });
    }
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      return send(200, { resource: this.origin, authorization_servers: [this.origin] });
    }
    if (url.pathname === '/oauth/register') {
      const body = json as { redirect_uris?: string[] };
      const clientId = `client-${++this.counter}`;
      this.clients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
      return send(201, { client_id: clientId, redirect_uris: body.redirect_uris ?? [] });
    }
    if (url.pathname === '/oauth/device_authorization') {
      if (!this.deviceAuthorizationSupported) {
        return send(404, { error: 'not_found' });
      }
      const clientId = form.client_id ?? '';
      if (!this.clients.has(clientId)) {
        return send(400, { error: 'invalid_client', error_description: 'Unknown client_id' });
      }
      const deviceCode = `aib_odc_${randomUUID().replace(/-/g, '')}`;
      const userCode = 'BCDF-GHJK';
      this.deviceCodes.set(deviceCode, {
        clientId,
        userCode,
        grant: { id: `grant-${++this.counter}`, revoked: false },
        polls: [...this.devicePollOutcomes],
      });
      return send(200, {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: `${this.origin}/oauth/device`,
        verification_uri_complete: `${this.origin}/oauth/device?user_code=${encodeURIComponent(userCode)}`,
        expires_in: 600,
        interval: 5,
      });
    }
    if (url.pathname === '/oauth/authorize') {
      const clientId = url.searchParams.get('client_id') ?? '';
      if (this.authorizeError) {
        return send(this.authorizeError.status, {
          error: this.authorizeError.error,
          error_description: 'rejected by test',
        });
      }
      if (!this.clients.has(clientId)) {
        return send(400, { error: 'invalid_client', error_description: 'Unknown client_id' });
      }
      if (
        url.searchParams.get('code_challenge_method') !== 'S256' ||
        url.searchParams.get('resource') !== this.origin ||
        !url.searchParams.get('redirect_uri')?.startsWith('http://127.0.0.1:')
      ) {
        return send(400, { error: 'invalid_request', error_description: 'bad authorize request' });
      }
      const id = randomUUID();
      this.pending.set(id, url);
      res.writeHead(302, { location: `${this.origin}/oauth/consent?authz=${id}` });
      return void res.end();
    }
    if (url.pathname === '/oauth/token') {
      return this.token(request, send);
    }
    if (url.pathname === '/oauth/revoke') {
      const entry = this.refreshTokens.get(form.token ?? '');
      if (entry) {
        entry.grant.revoked = true;
      }
      return send(200, {});
    }
    if (url.pathname.startsWith('/v1/')) {
      return this.meshRoute(request, url.pathname.slice(3), send);
    }
    return send(404, { error: 'not_found' });
  }

  private token(request: RecordedRequest, send: (status: number, body: unknown) => void) {
    const form = request.form;
    if (form.grant_type === 'authorization_code') {
      const entry = this.codes.get(form.code ?? '');
      this.codes.delete(form.code ?? '');
      const verifier = form.code_verifier ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (
        !entry ||
        entry.clientId !== form.client_id ||
        entry.redirectUri !== form.redirect_uri ||
        entry.challenge !== challenge ||
        form.resource !== this.origin
      ) {
        return send(400, { error: 'invalid_grant', error_description: 'bad code or verifier' });
      }
      return send(200, this.issue(entry.grant));
    }
    if (form.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      const entry = this.deviceCodes.get(form.device_code ?? '');
      if (!entry || entry.clientId !== form.client_id || form.resource !== this.origin) {
        return send(400, { error: 'invalid_grant', error_description: 'unknown device_code' });
      }
      const next = entry.polls.shift() ?? 'approve';
      if (next === 'authorization_pending') {
        return send(400, { error: 'authorization_pending', error_description: 'pending' });
      }
      if (next === 'slow_down') {
        return send(400, { error: 'slow_down', error_description: 'slow down' });
      }
      if (next === 'expired_token') {
        return send(400, { error: 'expired_token', error_description: 'device code expired' });
      }
      if (next === 'access_denied') {
        return send(403, { error: 'access_denied', error_description: 'user denied' });
      }
      this.deviceCodes.delete(form.device_code ?? '');
      return send(200, this.issue(entry.grant));
    }
    if (form.grant_type === 'refresh_token') {
      if (this.refreshFailure) {
        return send(this.refreshFailure.status, {
          error: this.refreshFailure.error,
          error_description: 'refresh refused by test',
        });
      }
      const entry = this.refreshTokens.get(form.refresh_token ?? '');
      if (!entry || entry.grant.revoked) {
        return send(400, { error: 'invalid_grant', error_description: 'unknown refresh token' });
      }
      if (entry.used) {
        // Reuse detection: the whole grant dies.
        entry.grant.revoked = true;
        return send(400, { error: 'invalid_grant', error_description: 'refresh token reuse' });
      }
      entry.used = true;
      return send(200, this.issue(entry.grant));
    }
    return send(400, { error: 'unsupported_grant_type' });
  }

  private async meshRoute(
    request: RecordedRequest,
    path: string,
    send: (status: number, body: unknown) => void,
  ): Promise<void> {
    const auth = String(request.headers.authorization ?? '');
    const token = auth.replace(/^Bearer /, '');
    const grant = this.accessTokens.get(token);
    const patOk = token === PAT;
    if (!patOk && (!grant || grant.revoked)) {
      return send(401, {
        code: 'UNAUTHORIZED',
        status: 401,
        message: 'access token expired',
        data: { code: 'token_expired' },
      });
    }
    const handler = this.mesh.get(path);
    if (!handler) {
      return send(404, { code: 'NOT_FOUND', status: 404, message: `no route ${path}` });
    }
    const reply = await handler(request);
    return send(reply.status ?? 200, reply.body);
  }
}

export function policyError(code: string, status = 403): MeshReply {
  return {
    status,
    body: {
      code: 'FORBIDDEN',
      status,
      message: 'denied',
      data: { code, trace_id: 'trace-123' },
    },
  };
}
