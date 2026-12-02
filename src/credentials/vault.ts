import type { ConfigStore, StorageKind } from '../config.ts';
import type { CliContext } from '../context.ts';
import { CliError, ExitCode } from '../errors.ts';
import { InsecureFileStore } from './file-store.ts';
import { osKeychainFor } from './keychain.ts';
import type { SecretStore } from './secret-store.ts';

/** OAuth credential persisted by `aibrain login` (JSON inside the keychain item / insecure file). */
export type StoredCredential = {
  v: 1;
  apiUrl: string;
  issuer: string;
  /** RFC 8707 resource the grant is bound to (API root for the CLI transport). */
  resource: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  accessToken: string;
  /** Epoch milliseconds. */
  accessExpiresAt: number;
  refreshToken: string;
  scopes: string[];
  /** Workspace the grant is bound to, when known. */
  workspaceId?: string;
  obtainedAt: number;
};

export type VaultStatus = {
  storage: StorageKind | 'none';
  storeKind: SecretStore['kind'] | 'none';
  secure: boolean;
};

const accountFor = (apiUrl: string) => `oauth:${apiUrl}`;

export const INSECURE_WARNING =
  'WARNING: --insecure-storage keeps your AI Brain tokens in a plaintext file (mode 0600). ' +
  'Anyone who can read your home directory can use them. Prefer an OS keychain, or run ' +
  '`aibrain logout` when you are done.';

/**
 * Chooses between the OS keychain and the explicit insecure file. The file is NEVER chosen
 * implicitly: a machine without a keychain gets an error that names the opt-in flag.
 */
export class CredentialVault {
  constructor(
    private readonly ctx: CliContext,
    private readonly config: ConfigStore,
  ) {}

  private keychain(): SecretStore | undefined {
    return this.ctx.keychain ?? osKeychainFor(this.ctx.platform, this.ctx.exec);
  }

  private fileStore(): InsecureFileStore {
    return new InsecureFileStore(this.config.dir);
  }

  async load(apiUrl: string): Promise<StoredCredential | undefined> {
    const profile = (await this.config.read()).profiles[apiUrl];
    const order: StorageKind[] =
      profile?.storage === 'insecure-file' ? ['insecure-file'] : ['keychain', 'insecure-file'];
    for (const kind of order) {
      const store = kind === 'keychain' ? this.keychain() : this.fileStore();
      if (!store) {
        continue;
      }
      if (kind === 'keychain' && !(await store.available())) {
        continue;
      }
      const raw = await store.get(accountFor(apiUrl));
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as StoredCredential;
          if (parsed && parsed.v === 1 && typeof parsed.refreshToken === 'string') {
            return parsed;
          }
        } catch {
          // Corrupt record: treat as logged out.
        }
      }
    }
    return undefined;
  }

  async save(
    apiUrl: string,
    credential: StoredCredential,
    opts: { insecure: boolean },
  ): Promise<{ storage: StorageKind; storeKind: SecretStore['kind'] }> {
    const payload = JSON.stringify(credential);
    if (opts.insecure) {
      const store = this.fileStore();
      await store.set(accountFor(apiUrl), payload);
      await this.config.updateProfile(apiUrl, { storage: 'insecure-file' });
      return { storage: 'insecure-file', storeKind: store.kind };
    }
    const keychain = this.keychain();
    if (!keychain || !(await keychain.available())) {
      throw new CliError(
        ExitCode.error,
        'keychain_unavailable',
        'No OS keychain is available to store your AI Brain credentials.',
        {
          hint: 'On Linux install libsecret (`secret-tool`) and a Secret Service provider, or pass --insecure-storage to opt into a 0600 plaintext file. For headless use set AIBRAIN_TOKEN instead.',
        },
      );
    }
    try {
      await keychain.set(accountFor(apiUrl), payload);
    } catch (error) {
      throw new CliError(
        ExitCode.error,
        'keychain_write_failed',
        error instanceof Error ? error.message : 'Keychain write failed',
        { hint: 'Retry, or pass --insecure-storage to use a 0600 plaintext file instead.' },
      );
    }
    // A prior insecure file copy must not outlive a move to the keychain.
    await this.fileStore().delete(accountFor(apiUrl));
    await this.config.updateProfile(apiUrl, { storage: 'keychain' });
    return { storage: 'keychain', storeKind: keychain.kind };
  }

  /** Persist a rotated credential in whichever store already holds it. */
  async update(apiUrl: string, credential: StoredCredential): Promise<void> {
    const profile = (await this.config.read()).profiles[apiUrl];
    const insecure = profile?.storage === 'insecure-file';
    await this.save(apiUrl, credential, { insecure });
  }

  async clear(apiUrl: string): Promise<void> {
    const keychain = this.keychain();
    if (keychain && (await keychain.available())) {
      await keychain.delete(accountFor(apiUrl));
    }
    await this.fileStore().delete(accountFor(apiUrl));
    await this.config.updateProfile(apiUrl, { storage: undefined });
  }

  async status(apiUrl: string): Promise<VaultStatus> {
    const profile = (await this.config.read()).profiles[apiUrl];
    if (profile?.storage === 'insecure-file') {
      return { storage: 'insecure-file', storeKind: 'insecure-file', secure: false };
    }
    const keychain = this.keychain();
    if (profile?.storage === 'keychain' && keychain) {
      return { storage: 'keychain', storeKind: keychain.kind, secure: true };
    }
    return { storage: 'none', storeKind: 'none', secure: true };
  }
}
