import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/main.ts';
import { approvingBrowser, createHarness, type Harness } from './harness.ts';
import { MockApi } from './mock-api.ts';

let api: MockApi;
let h: Harness;

const account = () => `oauth:${api.origin}`;
const stored = () => JSON.parse(h.keychain.items.get(account()) as string);

beforeEach(async () => {
  api = await MockApi.start();
  api.on('/tasks/list', { body: { objects: [] } });
  h = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
  expect((await h.run(['login'])).code).toBe(0);
});
afterEach(async () => {
  await h.cleanup();
  await api.close();
});

describe('automatic token refresh', () => {
  it('does not refresh while the access token is fresh', async () => {
    const tokensBefore = api.tokenRequests().length;
    expect((await h.run(['list', 'task'])).code).toBe(0);
    expect(api.tokenRequests()).toHaveLength(tokensBefore);
  });

  it('refreshes an expired access token, persists the rotated refresh token, then calls the API', async () => {
    const before = stored();
    h.clock.now += 25 * 60_000;
    const result = await h.run(['list', 'task', '--json']);
    expect(result.code).toBe(0);

    const refreshes = api.tokenRequests().filter((r) => r.form.grant_type === 'refresh_token');
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]?.form).toMatchObject({
      refresh_token: before.refreshToken,
      client_id: before.clientId,
      resource: api.origin,
    });
    const after = stored();
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(after.accessToken).not.toBe(before.accessToken);
    const call = api.meshRequests('/tasks/list').at(-1);
    expect(call?.headers.authorization).toBe(`Bearer ${after.accessToken}`);
  });

  it('refreshes proactively inside the 60 s skew window', async () => {
    h.clock.now += 1200_000 - 30_000;
    await h.run(['list', 'task']);
    expect(api.tokenRequests().filter((r) => r.form.grant_type === 'refresh_token')).toHaveLength(
      1,
    );
  });

  it('retries once after a server-side 401 token_expired using a forced refresh', async () => {
    api.invalidateAccessTokens();
    const result = await h.run(['list', 'task', '--json']);
    expect(result.code).toBe(0);
    expect(api.tokenRequests().filter((r) => r.form.grant_type === 'refresh_token')).toHaveLength(
      1,
    );
    expect(api.meshRequests('/tasks/list')).toHaveLength(2);
  });

  it('gives up with exit 3 when the retry is rejected too (no refresh loop)', async () => {
    api.on('/tasks/list', {
      status: 401,
      body: { code: 'UNAUTHORIZED', status: 401, message: 'nope', data: { code: 'token_expired' } },
    });
    // The mock accepts the token, but the route keeps answering token_expired.
    const result = await h.run(['list', 'task', '--json']);
    expect(result.code).toBe(3);
    expect(api.tokenRequests().filter((r) => r.form.grant_type === 'refresh_token')).toHaveLength(
      1,
    );
    expect(api.meshRequests('/tasks/list')).toHaveLength(2);
  });

  it('never presents a rotated refresh token twice: invalid_grant clears the credential (exit 3)', async () => {
    const original = stored();
    h.clock.now += 25 * 60_000;
    // First refresh rotates the token...
    await h.run(['list', 'task']);
    // ...simulate a stale copy of the OLD refresh token (restored backup, other machine).
    h.keychain.items.set(
      account(),
      JSON.stringify({ ...stored(), refreshToken: original.refreshToken, accessExpiresAt: 0 }),
    );
    const before = api.tokenRequests().length;
    const result = await h.run(['list', 'task', '--json']);
    expect(result.code).toBe(3);
    expect(result.envelope.error.code).toBe('session_expired');
    expect(api.tokenRequests().length - before).toBe(1);
    expect(h.keychain.items.size).toBe(0);
    // The next call does not touch the token endpoint again.
    const again = await h.run(['list', 'task', '--json']);
    expect(again.envelope.error.code).toBe('not_logged_in');
    expect(api.tokenRequests().length - before).toBe(1);
  });

  it('maps a refused refresh (access_denied / 403) to exit 4', async () => {
    h.clock.now += 25 * 60_000;
    api.refreshFailure = { status: 403, error: 'access_denied' };
    const result = await h.run(['list', 'task', '--json']);
    expect(result.code).toBe(4);
    expect(result.envelope.error.code).toBe('external_access_denied');
    // The credential is kept: access may be re-enabled later.
    expect(h.keychain.items.size).toBe(1);
  });

  it('serializes concurrent processes: only one refresh, both succeed', async () => {
    h.clock.now += 25 * 60_000;
    const quiet = { stdout: { write: () => undefined }, stderr: { write: () => undefined } };
    const [a, b] = await Promise.all([
      runCli(['list', 'task', '--json'], { ...h.ctx, ...quiet }),
      runCli(['list', 'task', '--json'], { ...h.ctx, ...quiet }),
    ]);
    expect([a, b]).toEqual([0, 0]);
    expect(api.tokenRequests().filter((r) => r.form.grant_type === 'refresh_token')).toHaveLength(
      1,
    );
  });

  it('reuses the persisted rotated token on later runs without refreshing again', async () => {
    h.clock.now += 25 * 60_000;
    // A peer already refreshed and stored fresh credentials (simulated by a first refresh).
    await h.run(['list', 'task']);
    const refreshed = api.tokenRequests().length;
    h.clock.now += 1000;
    await h.run(['list', 'task']);
    expect(api.tokenRequests()).toHaveLength(refreshed);
  });
});

describe('headless PAT', () => {
  it('uses AIBRAIN_TOKEN verbatim, never refreshes, and maps 401 to exit 3', async () => {
    const pat = await createHarness({
      apiUrl: api.origin,
      env: {
        AIBRAIN_TOKEN: 'aib_pat_wrong',
        AIBRAIN_WORKSPACE: '11111111-1111-4111-8111-111111111111',
      },
    });
    try {
      const result = await pat.run(['list', 'task', '--json']);
      expect(result.code).toBe(3);
      expect(api.meshRequests('/tasks/list').at(-1)?.headers.authorization).toBe(
        'Bearer aib_pat_wrong',
      );
      expect(api.tokenRequests().filter((r) => r.form.grant_type === 'refresh_token')).toHaveLength(
        0,
      );
      expect(result.stderr).not.toContain('aib_pat_wrong');
    } finally {
      await pat.cleanup();
    }
  });

  it('rejects an AIBRAIN_TOKEN that is not a PAT with a usage error', async () => {
    const bad = await createHarness({ apiUrl: api.origin, env: { AIBRAIN_TOKEN: 'aib_oat_123' } });
    try {
      const result = await bad.run(['list', 'task', '--json']);
      expect(result.code).toBe(2);
      expect(result.stderr).not.toContain('aib_oat_123');
    } finally {
      await bad.cleanup();
    }
  });
});
