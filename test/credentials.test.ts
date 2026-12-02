import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore, configDir, normalizeApiUrl, resolveApiUrl } from '../src/config.ts';
import type { CliContext, ExecFn, ExecResult } from '../src/context.ts';
import { InsecureFileStore } from '../src/credentials/file-store.ts';
import {
  LibsecretStore,
  MacosKeychainStore,
  osKeychainFor,
  WindowsCredentialStore,
} from '../src/credentials/keychain.ts';
import { MemorySecretStore } from '../src/credentials/secret-store.ts';
import { CredentialVault, type StoredCredential } from '../src/credentials/vault.ts';
import { computeChallenge, createPkce, randomState } from '../src/oauth/pkce.ts';
import { createHarness, type Harness } from './harness.ts';

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const credential = (patch: Partial<StoredCredential> = {}): StoredCredential => ({
  v: 1,
  apiUrl: 'https://api.example.com',
  issuer: 'https://api.example.com',
  resource: 'https://api.example.com',
  clientId: 'client-1',
  tokenEndpoint: 'https://api.example.com/oauth/token',
  revocationEndpoint: 'https://api.example.com/oauth/revoke',
  accessToken: 'aib_oat_a',
  accessExpiresAt: 1,
  refreshToken: 'aib_ort_a',
  scopes: ['ext:read'],
  obtainedAt: 1,
  ...patch,
});

type Call = {
  command: string;
  args: readonly string[];
  input?: string;
  env?: Record<string, string>;
};
function fakeExec(handler: (call: Call) => Partial<ExecResult>): { exec: ExecFn; calls: Call[] } {
  const calls: Call[] = [];
  const exec: ExecFn = async (command, args, opts) => {
    const call: Call = {
      command,
      args,
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
    };
    calls.push(call);
    return { code: 0, stdout: '', stderr: '', ...handler(call) };
  };
  return { exec, calls };
}

describe('PKCE', () => {
  it('matches the RFC 7636 appendix B vector and generates 43-char verifiers', () => {
    expect(computeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
    const pkce = createPkce();
    expect(pkce.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pkce.method).toBe('S256');
    expect(createPkce().verifier).not.toBe(pkce.verifier);
    expect(randomState()).not.toBe(randomState());
  });
});

describe('config', () => {
  it('resolves the config directory per platform', () => {
    const base = { env: {}, homedir: '/home/u' };
    expect(configDir({ ...base, platform: 'linux' })).toBe('/home/u/.config/aibrain');
    expect(configDir({ ...base, platform: 'linux', env: { XDG_CONFIG_HOME: '/x' } })).toBe(
      '/x/aibrain',
    );
    expect(configDir({ ...base, platform: 'win32', env: { APPDATA: 'C:\\A' } })).toBe(
      path.join('C:\\A', 'aibrain'),
    );
    expect(configDir({ ...base, platform: 'darwin', env: { AIBRAIN_CONFIG_DIR: '/custom' } })).toBe(
      '/custom',
    );
  });

  it('only accepts https API URLs, or http on loopback', () => {
    expect(normalizeApiUrl('https://api.example.com/')).toBe('https://api.example.com');
    expect(normalizeApiUrl('http://127.0.0.1:3107')).toBe('http://127.0.0.1:3107');
    expect(() => normalizeApiUrl('http://api.example.com')).toThrow();
    expect(() => normalizeApiUrl('https://user:pw@api.example.com')).toThrow();
    expect(() => normalizeApiUrl('nonsense')).toThrow();
  });

  it('prefers flag over env over saved config over the default', async () => {
    h = await createHarness({ env: { AIBRAIN_API_URL: 'https://env.example.com' } });
    const store = new ConfigStore(h.configDir);
    await store.updateProfile('https://saved.example.com', { workspaceId: 'w' }, true);
    const file = await store.read();
    const ctx = h.ctx as CliContext;
    expect((await resolveApiUrl(ctx, file, 'https://flag.example.com')).apiUrl).toBe(
      'https://flag.example.com',
    );
    expect((await resolveApiUrl(ctx, file, undefined)).apiUrl).toBe('https://env.example.com');
    const noEnv = { ...ctx, env: {} };
    expect((await resolveApiUrl(noEnv, file, undefined)).apiUrl).toBe('https://saved.example.com');
    expect((await resolveApiUrl(noEnv, { version: 1, profiles: {} }, undefined)).apiUrlSource).toBe(
      'default',
    );
  });

  it('writes config.json with 0600 permissions and never stores tokens', async () => {
    h = await createHarness();
    const store = new ConfigStore(h.configDir);
    await store.updateProfile(
      'https://api.example.com',
      { workspaceId: 'w', clientId: 'c', storage: 'keychain' },
      true,
    );
    const raw = await readFile(store.file, 'utf8');
    expect(raw).not.toMatch(/aib_/);
    if (process.platform !== 'win32') {
      expect((await stat(store.file)).mode & 0o777).toBe(0o600);
    }
  });
});

describe('credential vault', () => {
  it('stores in the keychain, never creates the plaintext file, and reads back', async () => {
    h = await createHarness();
    const vault = new CredentialVault(h.ctx, new ConfigStore(h.configDir));
    const saved = await vault.save('https://api.example.com', credential(), { insecure: false });
    expect(saved).toEqual({ storage: 'keychain', storeKind: 'memory' });
    expect(await vault.load('https://api.example.com')).toMatchObject({
      refreshToken: 'aib_ort_a',
    });
    expect(await vault.status('https://api.example.com')).toMatchObject({
      storage: 'keychain',
      secure: true,
    });
    await expect(stat(path.join(h.configDir, 'credentials.json'))).rejects.toThrow();
  });

  it('errors with an actionable hint instead of silently falling back to plaintext', async () => {
    h = await createHarness({ keychain: new MemorySecretStore(false) });
    const vault = new CredentialVault(h.ctx, new ConfigStore(h.configDir));
    await expect(
      vault.save('https://api.example.com', credential(), { insecure: false }),
    ).rejects.toMatchObject({
      code: 'keychain_unavailable',
      hint: expect.stringContaining('--insecure-storage'),
    });
    await expect(stat(path.join(h.configDir, 'credentials.json'))).rejects.toThrow();
  });

  it('keeps one credential per API origin and clears both stores on logout', async () => {
    h = await createHarness();
    const vault = new CredentialVault(h.ctx, new ConfigStore(h.configDir));
    await vault.save('https://a.example.com', credential({ refreshToken: 'ra' }), {
      insecure: false,
    });
    await vault.save('https://b.example.com', credential({ refreshToken: 'rb' }), {
      insecure: true,
    });
    expect((await vault.load('https://a.example.com'))?.refreshToken).toBe('ra');
    expect((await vault.load('https://b.example.com'))?.refreshToken).toBe('rb');
    await vault.clear('https://b.example.com');
    expect(await vault.load('https://b.example.com')).toBeUndefined();
    expect((await vault.load('https://a.example.com'))?.refreshToken).toBe('ra');
  });

  it('moving from the insecure file to the keychain removes the plaintext copy', async () => {
    h = await createHarness();
    const vault = new CredentialVault(h.ctx, new ConfigStore(h.configDir));
    await vault.save('https://api.example.com', credential(), { insecure: true });
    await vault.save('https://api.example.com', credential(), { insecure: false });
    const file = new InsecureFileStore(h.configDir);
    expect(await file.get('oauth:https://api.example.com')).toBeUndefined();
  });

  it('treats a corrupt record as logged out', async () => {
    h = await createHarness();
    h.keychain.items.set('oauth:https://api.example.com', '{not json');
    const vault = new CredentialVault(h.ctx, new ConfigStore(h.configDir));
    expect(await vault.load('https://api.example.com')).toBeUndefined();
  });
});

describe('insecure file store', () => {
  it('writes a 0600 file in a 0700 directory and round-trips values', async () => {
    h = await createHarness();
    const dir = path.join(h.root, 'secure');
    const store = new InsecureFileStore(dir);
    await store.set('a', 'one');
    await store.set('b', 'two');
    await store.delete('a');
    expect(await store.get('a')).toBeUndefined();
    expect(await store.get('b')).toBe('two');
    if (process.platform !== 'win32') {
      expect((await stat(store.file)).mode & 0o777).toBe(0o600);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it('re-tightens permissions when rewriting a loosened file', async () => {
    if (process.platform === 'win32') return;
    h = await createHarness();
    const dir = path.join(h.root, 'loose');
    await mkdir(dir, { recursive: true });
    const store = new InsecureFileStore(dir);
    await writeFile(store.file, '{}', { mode: 0o644 });
    await chmod(store.file, 0o644);
    await store.set('a', 'x');
    expect((await stat(store.file)).mode & 0o777).toBe(0o600);
  });
});

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64url');

describe('OS keychain backends (fake exec; no real keychain is touched)', () => {
  it('macOS: generic-password add/find/delete under service "aibrain" with encoded values', async () => {
    const store = new Map<string, string>();
    const { exec, calls } = fakeExec((call) => {
      const [verb] = call.args;
      const account = call.args[call.args.indexOf('-a') + 1] as string;
      if (verb === 'add-generic-password') {
        store.set(account, call.args[call.args.indexOf('-w') + 1] as string);
        return {};
      }
      if (verb === 'find-generic-password') {
        const value = store.get(account);
        return value ? { stdout: `${value}\n` } : { code: 44 };
      }
      if (verb === 'delete-generic-password') {
        store.delete(account);
        return {};
      }
      return { code: 1, stderr: 'usage: security' };
    });
    const keychain = new MacosKeychainStore(exec);
    expect(await keychain.available()).toBe(true);
    await keychain.set('oauth:x', '{"secret":"päss wörd\\n"}');
    expect(await keychain.get('oauth:x')).toBe('{"secret":"päss wörd\\n"}');
    const add = calls.find((c) => c.args[0] === 'add-generic-password');
    expect(add?.command).toBe('security');
    expect(add?.args).toEqual(expect.arrayContaining(['-U', '-s', 'aibrain', '-a', 'oauth:x']));
    expect(add?.args).not.toContain('{"secret":"päss wörd\\n"}');
    await keychain.delete('oauth:x');
    expect(await keychain.get('oauth:x')).toBeUndefined();
  });

  it('macOS: a failing add surfaces an error without leaking the secret', async () => {
    const { exec } = fakeExec(() => ({ code: 1, stderr: 'denied' }));
    await expect(new MacosKeychainStore(exec).set('a', 'super-secret')).rejects.toThrow(
      /Keychain write failed/,
    );
    await expect(new MacosKeychainStore(exec).set('a', 'super-secret')).rejects.not.toThrow(
      /super-secret/,
    );
  });

  it('Linux: secret-tool passes the secret on stdin only', async () => {
    const store = new Map<string, string>();
    const { exec, calls } = fakeExec((call) => {
      const account = call.args[call.args.indexOf('account') + 1] as string;
      if (call.args[0] === 'store') {
        store.set(account, call.input ?? '');
        return {};
      }
      if (call.args[0] === 'lookup') {
        const value = store.get(account);
        return value ? { stdout: value } : { code: 1 };
      }
      if (call.args[0] === 'clear') {
        store.delete(account);
        return {};
      }
      return {};
    });
    const keychain = new LibsecretStore(exec);
    expect(await keychain.available()).toBe(true);
    await keychain.set('oauth:x', 'the-secret');
    expect(await keychain.get('oauth:x')).toBe('the-secret');
    const set = calls.find((c) => c.args[0] === 'store');
    expect(set?.input).toBe(b64('the-secret'));
    expect(JSON.stringify(set?.args)).not.toContain('the-secret');
    await keychain.delete('oauth:x');
    expect(await keychain.get('oauth:x')).toBeUndefined();
  });

  it('Linux: reports unavailable when the Secret Service cannot be reached', async () => {
    const { exec } = fakeExec(() => ({ code: 1, stderr: 'Cannot autolaunch D-Bus without X11' }));
    expect(await new LibsecretStore(exec).available()).toBe(false);
    const missing: ExecFn = async () => {
      throw new Error('ENOENT');
    };
    expect(await new LibsecretStore(missing).available()).toBe(false);
  });

  it('Windows: PasswordVault script gets account and secret through the environment, not argv', async () => {
    const { exec, calls } = fakeExec((call) => {
      if (call.input?.includes('RetrievePassword')) {
        return { stdout: `${b64('win-secret')}\r\n` };
      }
      return { stdout: 'ok' };
    });
    const keychain = new WindowsCredentialStore(exec);
    expect(await keychain.available()).toBe(true);
    await keychain.set('oauth:x', 'win-secret');
    const set = calls.find((c) => c.input?.includes('PasswordCredential'));
    expect(set?.command).toBe('powershell.exe');
    expect(set?.env).toEqual({
      AIBRAIN_CRED_ACCOUNT: 'oauth:x',
      AIBRAIN_CRED_SECRET: b64('win-secret'),
    });
    expect(JSON.stringify(set?.args)).not.toContain('win-secret');
    expect(set?.input).not.toContain('win-secret');
    expect(await keychain.get('oauth:x')).toBe('win-secret');
  });

  it('selects a backend per platform', () => {
    const exec = fakeExec(() => ({})).exec;
    expect(osKeychainFor('darwin', exec)?.kind).toBe('macos-keychain');
    expect(osKeychainFor('linux', exec)?.kind).toBe('libsecret');
    expect(osKeychainFor('win32', exec)?.kind).toBe('windows-credential-manager');
    expect(osKeychainFor('freebsd', exec)).toBeUndefined();
  });

  it('end to end: the vault uses the platform keychain through exec when no override is set', async () => {
    const items = new Map<string, string>();
    const { exec } = fakeExec((call) => {
      const account = call.args[call.args.indexOf('-a') + 1] as string;
      if (call.args[0] === 'add-generic-password') {
        items.set(account, call.args[call.args.indexOf('-w') + 1] as string);
      }
      if (call.args[0] === 'find-generic-password') {
        const v = items.get(account);
        return v ? { stdout: v } : { code: 44 };
      }
      return {
        code: call.args[0] === 'help' ? 1 : 0,
        stderr: call.args[0] === 'help' ? 'usage: security' : '',
      };
    });
    h = await createHarness({ exec });
    const ctx: CliContext = { ...h.ctx, keychain: undefined, platform: 'darwin' };
    const vault = new CredentialVault(ctx, new ConfigStore(h.configDir));
    await vault.save('https://api.example.com', credential(), { insecure: false });
    expect((await vault.load('https://api.example.com'))?.refreshToken).toBe('aib_ort_a');
  });
});
