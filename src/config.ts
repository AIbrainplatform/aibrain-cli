import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CliContext } from './context.ts';

/** Production API origin used when neither a flag, env var nor saved config names one. */
export const DEFAULT_API_URL = 'https://api.aibrainplatform.com';

export type StorageKind = 'keychain' | 'insecure-file';

export type ProfileConfig = {
  workspaceId?: string | undefined;
  /** Where `aibrain login` put the OAuth credential for this API. */
  storage?: StorageKind | undefined;
  /** RFC 7591 public client registered for this API (public identifier, not a secret). */
  clientId?: string | undefined;
};

export type ConfigFile = {
  version: 1;
  /** API origin used when no `--api-url` / `AIBRAIN_API_URL` is given. */
  apiUrl?: string;
  /** Per-API-origin state. */
  profiles: Record<string, ProfileConfig>;
};

export function configDir(ctx: Pick<CliContext, 'env' | 'platform' | 'homedir'>): string {
  const explicit = ctx.env.AIBRAIN_CONFIG_DIR;
  if (explicit) {
    return explicit;
  }
  if (ctx.platform === 'win32' && ctx.env.APPDATA) {
    return path.join(ctx.env.APPDATA, 'aibrain');
  }
  const xdg = ctx.env.XDG_CONFIG_HOME;
  return path.join(xdg && xdg.length > 0 ? xdg : path.join(ctx.homedir, '.config'), 'aibrain');
}

export function normalizeApiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid API URL: ${raw}`);
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('API URL must use https (http is only allowed for loopback hosts)');
  }
  if (url.username || url.password) {
    throw new Error('API URL must not contain credentials');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export class ConfigStore {
  readonly file: string;

  constructor(readonly dir: string) {
    this.file = path.join(dir, 'config.json');
  }

  async read(): Promise<ConfigFile> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<ConfigFile>;
      return {
        version: 1,
        ...(typeof raw.apiUrl === 'string' ? { apiUrl: raw.apiUrl } : {}),
        profiles: raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {},
      };
    } catch {
      return { version: 1, profiles: {} };
    }
  }

  async write(config: ConfigFile): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.file);
  }

  async updateProfile(apiUrl: string, patch: Partial<ProfileConfig>, makeDefault = false) {
    const config = await this.read();
    const next: ProfileConfig = { ...config.profiles[apiUrl], ...patch };
    for (const key of Object.keys(next) as (keyof ProfileConfig)[]) {
      if (next[key] === undefined) {
        delete next[key];
      }
    }
    config.profiles[apiUrl] = next;
    if (makeDefault || !config.apiUrl) {
      config.apiUrl = apiUrl;
    }
    await this.write(config);
    return next;
  }
}

export type ResolvedTarget = {
  apiUrl: string;
  apiUrlSource: 'flag' | 'env' | 'config' | 'default';
};

/** `--api-url` > `AIBRAIN_API_URL` > saved config > production default. */
export async function resolveApiUrl(
  ctx: CliContext,
  config: ConfigFile,
  flag: string | undefined,
): Promise<ResolvedTarget> {
  if (flag) {
    return { apiUrl: normalizeApiUrl(flag), apiUrlSource: 'flag' };
  }
  if (ctx.env.AIBRAIN_API_URL) {
    return { apiUrl: normalizeApiUrl(ctx.env.AIBRAIN_API_URL), apiUrlSource: 'env' };
  }
  if (config.apiUrl) {
    return { apiUrl: normalizeApiUrl(config.apiUrl), apiUrlSource: 'config' };
  }
  return { apiUrl: DEFAULT_API_URL, apiUrlSource: 'default' };
}
