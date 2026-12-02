import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CliContext, ExecFn } from '../src/context.ts';
import { MemorySecretStore } from '../src/credentials/secret-store.ts';
import type { ExitCodeValue } from '../src/errors.ts';
import { runCli } from '../src/main.ts';

// biome-ignore lint/suspicious/noExplicitAny: test assertions read arbitrary envelope fields
export type TestJson = any;

export type RunResult = {
  code: ExitCodeValue;
  stdout: string;
  stderr: string;
  /** Parsed JSON envelope from stdout (success) or stderr (failure). */
  envelope: TestJson;
};

export type Harness = {
  ctx: CliContext;
  root: string;
  home: string;
  cwd: string;
  configDir: string;
  keychain: MemorySecretStore;
  clock: { now: number };
  run: (argv: string[], overrides?: Partial<CliContext>) => Promise<RunResult>;
  cleanup: () => Promise<void>;
};

const noExec: ExecFn = async () => ({ code: 127, stdout: '', stderr: 'exec disabled in tests' });

export async function createHarness(
  opts: {
    apiUrl?: string;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    keychain?: MemorySecretStore;
    exec?: ExecFn;
    openBrowser?: CliContext['openBrowser'];
    readLine?: CliContext['readLine'];
    readStdin?: CliContext['readStdin'];
    stdinIsTTY?: boolean;
    loginTimeoutMs?: number;
    fetch?: typeof fetch;
  } = {},
): Promise<Harness> {
  const root = await mkdtemp(path.join(tmpdir(), 'aibrain-cli-test-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'cwd');
  const configDir = path.join(root, 'config');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const keychain = opts.keychain ?? new MemorySecretStore();
  const clock = { now: 1_800_000_000_000 };
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = {
    version: '9.9.9-test',
    env: {
      AIBRAIN_CONFIG_DIR: configDir,
      ...(opts.apiUrl ? { AIBRAIN_API_URL: opts.apiUrl } : {}),
      ...opts.env,
    },
    platform: opts.platform ?? 'darwin',
    homedir: home,
    cwd,
    stdout: { write: (chunk) => out.push(chunk) },
    stderr: { write: (chunk) => err.push(chunk) },
    stdinIsTTY: opts.stdinIsTTY ?? false,
    readStdin: opts.readStdin ?? (async () => ''),
    readLine: opts.readLine ?? (async () => undefined),
    fetch: opts.fetch ?? ((input, init) => fetch(input, init)),
    exec: opts.exec ?? noExec,
    openBrowser: opts.openBrowser ?? (async () => false),
    now: () => clock.now,
    keychain,
    loginTimeoutMs: opts.loginTimeoutMs,
  };
  const run: Harness['run'] = async (argv, overrides) => {
    out.length = 0;
    err.length = 0;
    const code = await runCli(argv, { ...ctx, ...overrides });
    const stdout = out.join('');
    const stderr = err.join('');
    let envelope: TestJson = {};
    for (const text of [stdout, stderr]) {
      const line = text.split('\n').find((l) => l.startsWith('{"schemaVersion"'));
      if (line) {
        envelope = JSON.parse(line);
        break;
      }
    }
    return { code, stdout, stderr, envelope };
  };
  return {
    ctx,
    root,
    home,
    cwd,
    configDir,
    keychain,
    clock,
    run,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/**
 * "Browser" for login tests: follows the authorize URL's consent redirect (like a user landing on
 * the consent page) and then approves, which makes the mock deliver the callback to the loopback
 * listener.
 */
export function approvingBrowser(
  api: {
    approve: (url: string, o?: { state?: string | null; iss?: string | null }) => Promise<Response>;
  },
  override?: { state?: string | null; iss?: string | null },
): CliContext['openBrowser'] {
  return async (url) => {
    api.approve(url, override).catch(() => undefined);
    return true;
  };
}
