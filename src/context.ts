import type { SecretStore } from './credentials/secret-store.ts';

export type ExecResult = { code: number; stdout: string; stderr: string };

export type ExecFn = (
  command: string,
  args: readonly string[],
  opts?: { input?: string; env?: Record<string, string> },
) => Promise<ExecResult>;

export type Writable = { write(chunk: string): unknown };

/**
 * Everything the CLI touches outside its own process memory. `main.ts` builds the real one;
 * tests build a fake with an in-memory keychain, a temp home directory and a mock `fetch`.
 */
export type CliContext = {
  version: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  homedir: string;
  /** Working directory used to resolve relative paths and `@file` inputs. */
  cwd: string;
  stdout: Writable;
  stderr: Writable;
  stdinIsTTY: boolean;
  /** Reads all of stdin (used for `@-` inputs). */
  readStdin: () => Promise<string>;
  /** Reads one line from stdin (used to paste a redirected URL with `--no-browser`). */
  readLine: (prompt: string) => Promise<string | undefined>;
  fetch: typeof fetch;
  exec: ExecFn;
  openBrowser: (url: string) => Promise<boolean>;
  now: () => number;
  /** Override wait timer between polling attempts (tests). */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Override the OS keychain (tests). */
  keychain?: SecretStore | undefined;
  /** Override the redirect listener wait / poll timers (tests). */
  loginTimeoutMs?: number | undefined;
};
