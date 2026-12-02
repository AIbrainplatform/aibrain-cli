import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SecretStore, SecretStoreKind } from './secret-store.ts';

/**
 * Plaintext JSON credential file with 0600 permissions. Only used with an explicit
 * `--insecure-storage` opt-in (or `AIBRAIN_INSECURE_STORAGE=1`) on machines without an OS keychain.
 */
export class InsecureFileStore implements SecretStore {
  readonly kind: SecretStoreKind = 'insecure-file';
  readonly file: string;

  constructor(private readonly dir: string) {
    this.file = path.join(dir, 'credentials.json');
  }

  async available(): Promise<boolean> {
    return true;
  }

  private async readAll(): Promise<Record<string, string>> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private async writeAll(items: Record<string, string>): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(items)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.file);
  }

  async get(account: string): Promise<string | undefined> {
    return (await this.readAll())[account];
  }

  async set(account: string, secret: string): Promise<void> {
    const items = await this.readAll();
    items[account] = secret;
    await this.writeAll(items);
  }

  async delete(account: string): Promise<void> {
    const items = await this.readAll();
    if (account in items) {
      delete items[account];
      await this.writeAll(items);
    }
  }
}
