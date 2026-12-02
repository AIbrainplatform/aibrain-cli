import type { ExecFn } from '../context.ts';
import { KEYCHAIN_SERVICE, type SecretStore, type SecretStoreKind } from './secret-store.ts';

/**
 * Secrets are stored base64url-encoded so quoting, newlines and non-ASCII never matter to the OS
 * tools. The encoding is not a security measure.
 */
function encode(secret: string): string {
  return Buffer.from(secret, 'utf8').toString('base64url');
}
function decode(stored: string): string {
  return Buffer.from(stored.trim(), 'base64url').toString('utf8');
}

/** macOS Keychain through the `security` CLI (generic password items, service `aibrain`). */
export class MacosKeychainStore implements SecretStore {
  readonly kind: SecretStoreKind = 'macos-keychain';
  constructor(private readonly exec: ExecFn) {}

  async available(): Promise<boolean> {
    try {
      // `security help` exits non-zero by design, but only when the binary exists does it print usage.
      const result = await this.exec('security', ['help']);
      return result.code === 0 || /usage/i.test(result.stderr + result.stdout);
    } catch {
      return false;
    }
  }

  async get(account: string): Promise<string | undefined> {
    const result = await this.exec('security', [
      'find-generic-password',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      account,
      '-w',
    ]);
    if (result.code !== 0) {
      return undefined;
    }
    const value = result.stdout.trim();
    return value.length > 0 ? decode(value) : undefined;
  }

  async set(account: string, secret: string): Promise<void> {
    // NOTE: `security` only accepts the password as an argument (`-w`), so it is briefly visible to
    // other processes of the same user in the process table. Documented limitation (README).
    const result = await this.exec('security', [
      'add-generic-password',
      '-U',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      account,
      '-l',
      'AI Brain CLI',
      '-w',
      encode(secret),
    ]);
    if (result.code !== 0) {
      throw new Error(`macOS Keychain write failed (security exit ${result.code})`);
    }
  }

  async delete(account: string): Promise<void> {
    // Exit 44 = item not found; deleting something that is not there is fine.
    await this.exec('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account]);
  }
}

/** Linux Secret Service (libsecret) through `secret-tool`; the secret travels on stdin only. */
export class LibsecretStore implements SecretStore {
  readonly kind: SecretStoreKind = 'libsecret';
  constructor(private readonly exec: ExecFn) {}

  async available(): Promise<boolean> {
    try {
      // `lookup` of a missing item exits 1 with no output when the service is reachable; a missing
      // binary throws, and an unreachable D-Bus session prints an error on stderr.
      const result = await this.exec('secret-tool', [
        'lookup',
        'service',
        KEYCHAIN_SERVICE,
        'account',
        '__aibrain_probe__',
      ]);
      return result.stderr.trim().length === 0;
    } catch {
      return false;
    }
  }

  async get(account: string): Promise<string | undefined> {
    const result = await this.exec('secret-tool', [
      'lookup',
      'service',
      KEYCHAIN_SERVICE,
      'account',
      account,
    ]);
    if (result.code !== 0 || result.stdout.trim().length === 0) {
      return undefined;
    }
    return decode(result.stdout);
  }

  async set(account: string, secret: string): Promise<void> {
    const result = await this.exec(
      'secret-tool',
      ['store', '--label=AI Brain CLI', 'service', KEYCHAIN_SERVICE, 'account', account],
      { input: encode(secret) },
    );
    if (result.code !== 0) {
      throw new Error(`Secret Service write failed (secret-tool exit ${result.code})`);
    }
  }

  async delete(account: string): Promise<void> {
    await this.exec('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'account', account]);
  }
}

/**
 * Windows Credential Manager through Windows PowerShell 5.1 and the WinRT `PasswordVault`.
 * Secrets and account names are passed through the child environment, never through arguments.
 */
export class WindowsCredentialStore implements SecretStore {
  readonly kind: SecretStoreKind = 'windows-credential-manager';
  constructor(private readonly exec: ExecFn) {}

  private run(script: string, account: string, secret?: string) {
    const env: Record<string, string> = { AIBRAIN_CRED_ACCOUNT: account };
    if (secret !== undefined) {
      env.AIBRAIN_CRED_SECRET = secret;
    }
    return this.exec(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      { input: script, env },
    );
  }

  async available(): Promise<boolean> {
    try {
      const result = await this.run(
        "[void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType=WindowsRuntime]; Write-Output 'ok'",
        '_',
      );
      return result.code === 0 && result.stdout.includes('ok');
    } catch {
      return false;
    }
  }

  async get(account: string): Promise<string | undefined> {
    const script = [
      '[void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType=WindowsRuntime]',
      '$v = New-Object Windows.Security.Credentials.PasswordVault',
      'try { $c = $v.Retrieve("aibrain", $env:AIBRAIN_CRED_ACCOUNT); $c.RetrievePassword(); Write-Output $c.Password } catch { exit 1 }',
    ].join('\n');
    const result = await this.run(script, account);
    if (result.code !== 0 || result.stdout.trim().length === 0) {
      return undefined;
    }
    return decode(result.stdout);
  }

  async set(account: string, secret: string): Promise<void> {
    const script = [
      '[void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType=WindowsRuntime]',
      '$v = New-Object Windows.Security.Credentials.PasswordVault',
      'try { $old = $v.Retrieve("aibrain", $env:AIBRAIN_CRED_ACCOUNT); $v.Remove($old) } catch { }',
      '$v.Add((New-Object Windows.Security.Credentials.PasswordCredential("aibrain", $env:AIBRAIN_CRED_ACCOUNT, $env:AIBRAIN_CRED_SECRET)))',
    ].join('\n');
    const result = await this.run(script, account, encode(secret));
    if (result.code !== 0) {
      throw new Error(`Windows Credential Manager write failed (exit ${result.code})`);
    }
  }

  async delete(account: string): Promise<void> {
    const script = [
      '[void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType=WindowsRuntime]',
      '$v = New-Object Windows.Security.Credentials.PasswordVault',
      'try { $c = $v.Retrieve("aibrain", $env:AIBRAIN_CRED_ACCOUNT); $v.Remove($c) } catch { }',
    ].join('\n');
    await this.run(script, account);
  }
}

export function osKeychainFor(platform: NodeJS.Platform, exec: ExecFn): SecretStore | undefined {
  switch (platform) {
    case 'darwin':
      return new MacosKeychainStore(exec);
    case 'linux':
      return new LibsecretStore(exec);
    case 'win32':
      return new WindowsCredentialStore(exec);
    default:
      return undefined;
  }
}
