/** Minimal secret storage abstraction. Values are opaque strings (a JSON credential record). */
export interface SecretStore {
  /** Stable label shown in `aibrain status` (`macos-keychain`, `libsecret`, `windows-credential-manager`, `insecure-file`). */
  readonly kind: SecretStoreKind;
  /** Whether the backing OS facility is usable on this machine right now. */
  available(): Promise<boolean>;
  get(account: string): Promise<string | undefined>;
  set(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<void>;
}

export type SecretStoreKind =
  | 'macos-keychain'
  | 'libsecret'
  | 'windows-credential-manager'
  | 'insecure-file'
  | 'memory';

export const KEYCHAIN_SERVICE = 'aibrain';

/** In-memory store (tests and `--json` dry runs). Never used by the real binary. */
export class MemorySecretStore implements SecretStore {
  readonly kind: SecretStoreKind = 'memory';
  readonly items = new Map<string, string>();

  constructor(private readonly isAvailable = true) {}

  async available(): Promise<boolean> {
    return this.isAvailable;
  }
  async get(account: string): Promise<string | undefined> {
    return this.items.get(account);
  }
  async set(account: string, secret: string): Promise<void> {
    this.items.set(account, secret);
  }
  async delete(account: string): Promise<void> {
    this.items.delete(account);
  }
}
