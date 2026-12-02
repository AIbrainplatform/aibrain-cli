import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemorySecretStore } from '../src/credentials/secret-store.ts';
import { approvingBrowser, createHarness, type Harness } from './harness.ts';
import { MockApi, WORKSPACE_ID } from './mock-api.ts';

let api: MockApi;
let h: Harness;

beforeEach(async () => {
  api = await MockApi.start();
});
afterEach(async () => {
  await h?.cleanup();
  await api.close();
});

const account = () => `oauth:${api.origin}`;
const noSecrets = (...texts: string[]) => {
  for (const text of texts) {
    expect(text).not.toMatch(/aib_oat_|aib_ort_|aib_pat_/);
  }
};

describe('aibrain login (OAuth 2.1 + PKCE, loopback)', () => {
  it('registers a public client, completes PKCE, stores tokens in the keychain and binds the workspace', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    const result = await h.run(['login', '--json']);

    expect(result.code).toBe(0);
    expect(result.envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      command: 'login',
      status: 'ok',
      exitCode: 0,
      data: {
        loggedIn: true,
        apiUrl: api.origin,
        workspaceId: WORKSPACE_ID,
        storage: { kind: 'memory', secure: true },
      },
    });
    noSecrets(result.stdout, result.stderr);

    const register = api.requests.find((r) => r.path === '/oauth/register');
    expect(register?.json).toMatchObject({
      redirect_uris: ['http://127.0.0.1/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:device_code',
      ],
    });

    const authorize = api.requests.find((r) => r.path === '/oauth/authorize');
    expect(authorize).toBeDefined();
    const stored = JSON.parse(h.keychain.items.get(account()) as string);
    expect(stored).toMatchObject({ v: 1, apiUrl: api.origin, workspaceId: WORKSPACE_ID });
    expect(stored.accessToken).toMatch(/^aib_oat_/);
    expect(stored.refreshToken).toMatch(/^aib_ort_/);

    const exchange = api.tokenRequests()[0]?.form;
    expect(exchange).toMatchObject({
      grant_type: 'authorization_code',
      resource: api.origin,
    });
    expect(exchange?.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(exchange?.code_verifier?.length).toBeGreaterThanOrEqual(43);
  });

  it('sends state, an S256 challenge and the resource parameter on the authorize request', async () => {
    let seen: URL | undefined;
    h = await createHarness({
      apiUrl: api.origin,
      openBrowser: async (url) => {
        seen = new URL(url);
        api.approve(url).catch(() => undefined);
        return true;
      },
    });
    expect((await h.run(['login'])).code).toBe(0);
    expect(seen?.searchParams.get('response_type')).toBe('code');
    expect(seen?.searchParams.get('code_challenge_method')).toBe('S256');
    expect(seen?.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(seen?.searchParams.get('state')?.length).toBeGreaterThanOrEqual(16);
    expect(seen?.searchParams.get('resource')).toBe(api.origin);
    expect(seen?.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  });

  it('reuses the cached client registration on the next login', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    await h.run(['login']);
    await h.run(['login']);
    expect(api.requests.filter((r) => r.path === '/oauth/register')).toHaveLength(1);
  });

  it('registers again when the server forgot the cached client', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    await h.run(['login']);
    api.forgetClients();
    const result = await h.run(['login', '--json']);
    expect(result.code).toBe(0);
    expect(api.requests.filter((r) => r.path === '/oauth/register')).toHaveLength(2);
    expect(result.stderr).toContain('registering again');
  });

  it('supports --no-browser: prints the URL and accepts the pasted redirect URL', async () => {
    const lines: string[] = [];
    let opened = false;
    h = await createHarness({
      apiUrl: api.origin,
      stdinIsTTY: true,
      openBrowser: async () => {
        opened = true;
        return true;
      },
    });
    const result = await h.run(['login', '--no-browser', '--json'], {
      stderr: { write: (chunk) => lines.push(chunk) },
      readLine: async () => {
        const url = lines.join('').match(/https?:\/\/\S+\/oauth\/authorize\?\S+/)?.[0];
        return api.callbackUrl(url as string);
      },
    });
    expect(opened).toBe(false);
    expect(result.code).toBe(0);
    expect(result.envelope.data.loggedIn).toBe(true);
  });

  it('accepts a bare pasted code with --no-browser', async () => {
    const lines: string[] = [];
    h = await createHarness({ apiUrl: api.origin, stdinIsTTY: true });
    const result = await h.run(['login', '--no-browser'], {
      stderr: { write: (chunk) => lines.push(chunk) },
      readLine: async () => {
        const url = lines.join('').match(/https?:\/\/\S+\/oauth\/authorize\?\S+/)?.[0];
        return new URL(api.callbackUrl(url as string)).searchParams.get('code') ?? '';
      },
    });
    expect(result.code).toBe(0);
  });

  it('aborts with exit 3 when the callback state does not match', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      openBrowser: approvingBrowser(api, { state: 'attacker-state' }),
    });
    const result = await h.run(['login', '--json']);
    expect(result.code).toBe(3);
    expect(result.envelope.error.code).toBe('oauth_state_mismatch');
    expect(h.keychain.items.size).toBe(0);
    expect(api.tokenRequests()).toHaveLength(0);
  });

  it('aborts when the callback names a different issuer (RFC 9207)', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      openBrowser: approvingBrowser(api, { iss: 'https://evil.example' }),
    });
    const result = await h.run(['login', '--json']);
    expect(result.code).toBe(3);
    expect(result.envelope.error.code).toBe('oauth_issuer_mismatch');
    expect(api.tokenRequests()).toHaveLength(0);
  });

  it('reports a denied consent as exit 3 with the OAuth error code', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      openBrowser: async (url) => {
        api.deny(url).catch(() => undefined);
        return true;
      },
    });
    const result = await h.run(['login', '--json']);
    expect(result.code).toBe(3);
    expect(result.envelope.error.code).toBe('oauth_access_denied');
  });

  it('fails fast when the authorization server rejects the request', async () => {
    api.authorizeError = { status: 400, error: 'invalid_request' };
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    const result = await h.run(['login', '--json']);
    expect(result.code).toBe(1);
    expect(result.envelope.error.code).toBe('oauth_invalid_request');
  });

  it('times out when nobody completes the sign-in', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      loginTimeoutMs: 150,
      openBrowser: async () => true,
    });
    const result = await h.run(['login', '--json']);
    expect(result.code).toBe(1);
    expect(result.envelope.error.code).toBe('login_timeout');
  });

  it('refuses plaintext storage unless --insecure-storage is given', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      keychain: new MemorySecretStore(false),
      openBrowser: approvingBrowser(api),
    });
    const refused = await h.run(['login', '--json']);
    expect(refused.code).toBe(1);
    expect(refused.envelope.error.code).toBe('keychain_unavailable');
    expect(refused.envelope.error.hint).toContain('--insecure-storage');
    await expect(stat(path.join(h.configDir, 'credentials.json'))).rejects.toThrow();
  });

  it('stores a 0600 file with a loud warning under --insecure-storage', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      keychain: new MemorySecretStore(false),
      openBrowser: approvingBrowser(api),
    });
    const result = await h.run(['login', '--insecure-storage', '--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('WARNING');
    expect(result.envelope.data.storage).toEqual({ kind: 'insecure-file', secure: false });
    const file = path.join(h.configDir, 'credentials.json');
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(h.configDir)).mode & 0o777).toBe(0o700);
    }
    expect(await readFile(file, 'utf8')).toContain('aib_ort_');
    // And it is used afterwards without repeating the flag.
    api.on('/tasks/list', { body: { objects: [] } });
    const list = await h.run(['list', 'task', '--json']);
    expect(list.code).toBe(0);
  });

  it('rejects scopes that are not ext:*', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    const result = await h.run(['login', '--scope', 'workspace.admin', '--json']);
    expect(result.code).toBe(2);
  });
});

describe('aibrain logout / whoami / status', () => {
  it('whoami is offline by default and never prints tokens', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    await h.run(['login']);
    const before = api.requests.length;
    const result = await h.run(['whoami', '--json']);
    expect(result.code).toBe(0);
    expect(api.requests.length).toBe(before);
    expect(result.envelope.data).toMatchObject({
      loggedIn: true,
      source: 'oauth',
      workspaceId: WORKSPACE_ID,
      scopes: ['ext:read', 'ext:propose'],
      refreshable: true,
      policy: { readable: false, mode: null },
    });
    expect(typeof result.envelope.data.accessExpiresAt).toBe('string');
    noSecrets(result.stdout, result.stderr);
  });

  it('status --online asks the server and reports the policy mode when readable', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    await h.run(['login']);
    api.on('/external-policy/get', { body: { mode: 'read_and_propose' } });
    const result = await h.run(['status', '--online', '--json']);
    expect(result.code).toBe(0);
    expect(result.envelope.data.policy).toEqual({ readable: true, mode: 'read_and_propose' });
    expect(result.envelope.data.workspace).toMatchObject({ id: WORKSPACE_ID, name: 'Acme' });
  });

  it('status --online reports an unreadable policy honestly', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    await h.run(['login']);
    api.on('/external-policy/get', { status: 403, body: { code: 'FORBIDDEN', status: 403 } });
    const result = await h.run(['whoami', '--online', '--json']);
    expect(result.code).toBe(0);
    expect(result.envelope.data.policy).toEqual({ readable: false, mode: null });
  });

  it('whoami exits 3 when not logged in', async () => {
    h = await createHarness({ apiUrl: api.origin });
    const result = await h.run(['whoami', '--json']);
    expect(result.code).toBe(3);
    expect(result.envelope).toMatchObject({
      status: 'auth_required',
      error: { code: 'not_logged_in' },
    });
  });

  it('whoami describes a headless PAT without calling the server', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      env: { AIBRAIN_TOKEN: 'aib_pat_secret', AIBRAIN_WORKSPACE: WORKSPACE_ID },
    });
    const result = await h.run(['whoami', '--json']);
    expect(result.code).toBe(0);
    expect(result.envelope.data).toMatchObject({ source: 'pat', refreshable: false });
    expect(result.stdout).not.toContain('aib_pat_secret');
  });

  it('logout revokes the grant server-side and deletes the local credential', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    await h.run(['login']);
    const stored = JSON.parse(h.keychain.items.get(account()) as string);
    const result = await h.run(['logout', '--json']);
    expect(result.code).toBe(0);
    expect(result.envelope.data).toMatchObject({
      loggedIn: false,
      revoked: true,
      removedLocal: true,
    });
    expect(h.keychain.items.size).toBe(0);
    const revoke = api.requests.find((r) => r.path === '/oauth/revoke');
    expect(revoke?.form.token).toBe(stored.refreshToken);
    expect(revoke?.form.client_id).toBe(stored.clientId);
    // The grant is dead: the old access token no longer works.
    api.invalidateAccessTokens();
    expect((await h.run(['list', 'task'])).code).toBe(3);
  });

  it('logout still deletes local credentials when the server is unreachable', async () => {
    h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    await h.run(['login']);
    const result = await h.run(['logout', '--json'], {
      fetch: async () => {
        throw new Error('offline');
      },
    });
    expect(result.code).toBe(0);
    expect(result.envelope.data).toMatchObject({ revoked: false, removedLocal: true });
    expect(h.keychain.items.size).toBe(0);
  });

  it('logout when not logged in is a no-op success', async () => {
    h = await createHarness({ apiUrl: api.origin });
    const result = await h.run(['logout', '--json']);
    expect(result.code).toBe(0);
    expect(result.envelope.data).toMatchObject({ loggedIn: false, removedLocal: false });
  });
});

describe('aibrain login --device (RFC 8628)', () => {
  it('prints verification URI + code, handles authorization_pending & slow_down (+5s), and stores tokens in keychain', async () => {
    api.devicePollOutcomes = ['authorization_pending', 'slow_down', 'approve'];
    h = await createHarness({ apiUrl: api.origin });
    const sleptMs: number[] = [];
    const result = await h.run(['login', '--device', '--json'], {
      sleep: async (ms) => {
        sleptMs.push(ms);
        h.clock.now += ms;
      },
    });

    expect(result.code).toBe(0);
    expect(result.envelope.data).toMatchObject({
      loggedIn: true,
      apiUrl: api.origin,
      workspaceId: WORKSPACE_ID,
      storage: { kind: 'memory', secure: true },
    });
    noSecrets(result.stdout, result.stderr);
    expect(result.stderr).toContain(`${api.origin}/oauth/device`);
    expect(result.stderr).toContain('BCDF-GHJK');
    expect(sleptMs).toEqual([5000, 5000, 10000]);

    const stored = JSON.parse(h.keychain.items.get(account()) as string);
    expect(stored.accessToken).toMatch(/^aib_oat_/);
    expect(stored.refreshToken).toMatch(/^aib_ort_/);
    expect(api.tokenRequests()[0]?.form).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      resource: api.origin,
    });
  });

  it('re-registers automatically when cached client is forgotten during device flow', async () => {
    h = await createHarness({ apiUrl: api.origin });
    const fastSleep = async (ms: number) => {
      h.clock.now += ms;
    };
    await h.run(['login', '--device'], { sleep: fastSleep });
    api.forgetClients();
    const again = await h.run(['login', '--device', '--json'], { sleep: fastSleep });
    expect(again.code).toBe(0);
    expect(api.requests.filter((r) => r.path === '/oauth/register')).toHaveLength(2);
    expect(again.stderr).toContain('registering again');
  });

  it('maps access_denied, expired_token, timeout, unsupported server and conflicting flags', async () => {
    h = await createHarness({ apiUrl: api.origin });
    const fastSleep = async (ms: number) => {
      h.clock.now += ms;
    };

    expect((await h.run(['login', '--device', '--no-browser', '--json'])).code).toBe(2);

    api.devicePollOutcomes = ['access_denied'];
    const denied = await h.run(['login', '--device', '--json'], { sleep: fastSleep });
    expect(denied.code).toBe(4);
    expect(denied.envelope.error.code).toBe('oauth_access_denied');

    api.devicePollOutcomes = ['expired_token'];
    const expired = await h.run(['login', '--device', '--json'], { sleep: fastSleep });
    expect(expired.code).toBe(3);
    expect(expired.envelope.error.code).toBe('oauth_expired_token');

    api.devicePollOutcomes = [
      'authorization_pending',
      'authorization_pending',
      'authorization_pending',
      'authorization_pending',
    ];
    const timedOut = await h.run(['login', '--device', '--json'], {
      loginTimeoutMs: 6_000,
      sleep: fastSleep,
    });
    expect(timedOut.code).toBe(1);
    expect(timedOut.envelope.error.code).toBe('login_timeout');

    api.deviceAuthorizationSupported = false;
    const unsupported = await h.run(['login', '--device', '--json']);
    expect(unsupported.code).toBe(1);
    expect(unsupported.envelope.error.code).toBe('oauth_device_unsupported');
  });

  it('suggests `aibrain login --device` automatically on SSH or headless terminals', async () => {
    h = await createHarness({
      apiUrl: api.origin,
      env: { SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22' },
      openBrowser: approvingBrowser(api),
    });
    const res = await h.run(['login']);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain('aibrain login --device');
  });
});
