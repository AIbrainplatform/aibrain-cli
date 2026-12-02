/**
 * Deterministic process exit codes. These are part of the CLI contract: agents branch on them.
 *
 * | code | meaning |
 * | ---- | ------- |
 * | 0 | success |
 * | 1 | error (network, server, not found, conflict, ...) |
 * | 2 | usage (bad arguments, invalid input) |
 * | 3 | auth (not logged in, token expired/revoked, grant stale) |
 * | 4 | policy denied (workspace policy, scope, role, EU gate, hard denylist) |
 * | 5 | pending approval (the change was proposed; a human must decide in the app) |
 */
export const ExitCode = {
  ok: 0,
  error: 1,
  usage: 2,
  auth: 3,
  policyDenied: 4,
  pendingApproval: 5,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export type CliStatus =
  | 'ok'
  | 'error'
  | 'usage'
  | 'auth_required'
  | 'policy_denied'
  | 'pending_approval';

export const STATUS_FOR_EXIT: Record<ExitCodeValue, CliStatus> = {
  0: 'ok',
  1: 'error',
  2: 'usage',
  3: 'auth_required',
  4: 'policy_denied',
  5: 'pending_approval',
};

export type CliErrorDetails = Record<string, unknown>;

/** A failure that maps to a stable exit code and a stable machine-readable `code` string. */
export class CliError extends Error {
  readonly exitCode: ExitCodeValue;
  readonly code: string;
  readonly hint: string | undefined;
  readonly traceId: string | undefined;
  readonly details: CliErrorDetails | undefined;

  constructor(
    exitCode: ExitCodeValue,
    code: string,
    message: string,
    opts: {
      hint?: string | undefined;
      traceId?: string | undefined;
      details?: CliErrorDetails;
    } = {},
  ) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.code = code;
    this.hint = opts.hint;
    this.traceId = opts.traceId;
    this.details = opts.details;
  }
}

export function usageError(message: string, hint?: string): CliError {
  return new CliError(ExitCode.usage, 'usage', message, { hint });
}

export function authError(code: string, message: string, hint?: string): CliError {
  return new CliError(ExitCode.auth, code, message, {
    hint: hint ?? 'Run `aibrain login` (interactive) or set AIBRAIN_TOKEN (headless PAT).',
  });
}
