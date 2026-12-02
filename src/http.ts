import type { CliContext } from './context.ts';
import { authError, CliError, ExitCode } from './errors.ts';
import type { AuthSession } from './session.ts';

/** Server denial codes mapped to actionable guidance (D297 / D298). Exit 4 unless noted. */
const POLICY_GUIDANCE: Record<string, { message: string; hint: string; exit?: 3 | 4 }> = {
  external_access_disabled: {
    message: 'External access is disabled for this workspace.',
    hint: 'A workspace owner must enable external harness access (mode read_only, read_and_propose or user_parity) in AI Brain settings.',
  },
  external_eu_strict_blocked: {
    message:
      'EU-strict residency blocks external access until an owner acknowledges the egress notice.',
    hint: 'A workspace owner must acknowledge the EU egress notice in AI Brain settings (requires recent re-authentication).',
  },
  external_transport_disabled: {
    message: 'The CLI / personal-access-token transport is disabled for this workspace.',
    hint: 'A workspace admin must enable CLI access (transport toggle) in AI Brain external-access settings.',
  },
  external_role_not_allowed: {
    message: 'Your workspace role is not allowed to use external harnesses.',
    hint: 'Ask a workspace admin to allow your role, or use a workspace where you are an admin.',
  },
  external_mutation_blocked: {
    message: 'Workspace policy is read-only for external harnesses.',
    hint: 'Reads still work. Ask an admin to allow proposals (read_and_propose) if you need to propose changes.',
  },
  external_proposal_required: {
    message: 'Workspace policy only allows external harnesses to propose changes for approval.',
    hint: 'Proposals should land in the AI Brain approvals inbox (exit 5). If this server build has not shipped the external proposal path yet, the write is refused: propose from the app, or ask an admin about user_parity.',
  },
  external_private_assistant_disabled: {
    message: 'Private assistant memory is not available to external harnesses in this workspace.',
    hint: 'Omit --include-private-memory; the assistant answers from company-authorized knowledge only.',
  },
  external_presign_disabled: {
    message: 'Presigned artifact downloads are disabled for external harnesses.',
    hint: 'Use the text snippets returned by search/get instead of artifact download URLs.',
  },
  workspace_paused: {
    message: 'The workspace is paused.',
    hint: 'Ask a workspace admin to resume the workspace.',
  },
  workspace_mismatch: {
    message: 'This credential is bound to a different workspace.',
    hint: 'Each login is bound to one workspace. Omit --workspace to use the bound one, or run `aibrain login` for the other workspace.',
  },
  insufficient_scope: {
    message: 'Your OAuth grant does not include the scope this command needs.',
    hint: 'Run `aibrain login --scope "ext:read ext:propose ..."` to authorize additional scopes.',
  },
  pat_scope_insufficient: {
    message: 'Your personal access token does not include the scope this command needs.',
    hint: 'Create a PAT with the needed ext:* scopes (ext:read, ext:propose, ext:agents, ext:assistant).',
  },
  external_grant_stale: {
    message: 'Your connection is stale because workspace permissions changed.',
    hint: 'Run `aibrain login` again to reconnect.',
    exit: 3,
  },
  external_access_revoked: {
    message: 'External access was revoked for this workspace.',
    hint: 'Create a new credential after an admin re-enables access, or run `aibrain login`.',
    exit: 3,
  },
  membership_revoked: {
    message: 'Your membership in this workspace was revoked.',
    hint: 'Ask a workspace admin to restore your access.',
  },
  membership_stale: {
    message: 'Your membership in this workspace could not be verified.',
    hint: 'Retry in a minute; if it persists, ask a workspace admin to check your membership.',
  },
  org_mismatch: {
    message: 'The credential does not match this workspace organization.',
    hint: 'Run `aibrain login` for this workspace.',
  },
};

export type ServerErrorBody = {
  code?: string;
  message?: string;
  traceId?: string;
  details?: Record<string, unknown>;
  status: number;
};

/** Reads both oRPC (`{ code, status, message, data: { code, trace_id, details } }`) and flat error bodies. */
export function parseServerError(status: number, text: string): ServerErrorBody {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { status, message: text.slice(0, 200) || `HTTP ${status}` };
  }
  const body = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const data = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<
    string,
    unknown
  >;
  const code =
    typeof data.code === 'string'
      ? data.code
      : typeof body.code === 'string'
        ? body.code
        : undefined;
  const traceId =
    typeof data.trace_id === 'string'
      ? data.trace_id
      : typeof body.trace_id === 'string'
        ? body.trace_id
        : undefined;
  const details =
    data.details && typeof data.details === 'object'
      ? (data.details as Record<string, unknown>)
      : body.details && typeof body.details === 'object'
        ? (body.details as Record<string, unknown>)
        : undefined;
  return {
    status,
    ...(code ? { code } : {}),
    ...(typeof body.message === 'string' ? { message: body.message } : {}),
    ...(traceId ? { traceId } : {}),
    ...(details ? { details } : {}),
  };
}

export function mapServerError(error: ServerErrorBody): CliError {
  const code = error.code ?? `http_${error.status}`;
  const opts = {
    ...(error.traceId ? { traceId: error.traceId } : {}),
    ...(error.details ? { details: error.details } : {}),
  };
  const guidance = error.code ? POLICY_GUIDANCE[error.code] : undefined;
  if (guidance) {
    return new CliError(guidance.exit ?? ExitCode.policyDenied, code, guidance.message, {
      hint: guidance.hint,
      ...opts,
    });
  }
  if (error.status === 401) {
    return new CliError(
      ExitCode.auth,
      code === 'http_401' ? 'unauthorized' : code,
      error.message ?? 'Unauthorized',
      {
        hint: 'Run `aibrain login`, or check that AIBRAIN_TOKEN is a valid workspace PAT.',
        ...opts,
      },
    );
  }
  if (error.status === 403) {
    return new CliError(ExitCode.policyDenied, code, error.message ?? 'Forbidden', {
      hint: 'The server policy denied this request. Approvals and admin actions are never available to external credentials.',
      ...opts,
    });
  }
  if (error.status === 400) {
    return new CliError(ExitCode.usage, code, error.message ?? 'Invalid request', {
      hint: 'Check the arguments; run the command with --help.',
      ...opts,
    });
  }
  if (error.status === 404) {
    return new CliError(ExitCode.error, 'not_found', error.message ?? 'Not found', opts);
  }
  if (error.status === 409 || error.code === 'CONFLICT') {
    return new CliError(ExitCode.error, 'conflict', error.message ?? 'Version conflict', {
      hint: 'Re-read the object, then retry with its current version.',
      ...opts,
    });
  }
  if (error.status === 429) {
    return new CliError(ExitCode.error, 'rate_limited', error.message ?? 'Rate limited', {
      hint: 'Wait and retry; the server limits request rates per principal.',
      ...opts,
    });
  }
  return new CliError(
    ExitCode.error,
    code,
    error.message ?? `Server error (HTTP ${error.status})`,
    opts,
  );
}

export type CallOptions = {
  /** Sent as the `Idempotency-Key` header (mutations). */
  idempotencyKey?: string | undefined;
};

/** JSON client for the mesh `/v1` HTTP surface (the public OpenAPI contract). */
export class MeshClient {
  constructor(
    private readonly ctx: CliContext,
    private readonly session: AuthSession,
  ) {}

  get apiUrl(): string {
    return this.session.apiUrl;
  }

  async call<T = unknown>(path: string, input: unknown, opts: CallOptions = {}): Promise<T> {
    let token = await this.session.getAccessToken();
    for (let attempt = 0; ; attempt++) {
      const response = await this.send(path, input, token, opts);
      const text = await response.text();
      if (response.ok) {
        try {
          return (text.length > 0 ? JSON.parse(text) : null) as T;
        } catch {
          throw new CliError(
            ExitCode.error,
            'invalid_response',
            'The server returned a non-JSON response.',
          );
        }
      }
      const parsed = parseServerError(response.status, text);
      // One refresh-and-retry for an expired OAuth access token. Never for PATs or other 401s.
      if (
        response.status === 401 &&
        attempt === 0 &&
        this.session.source === 'oauth' &&
        (parsed.code === 'token_expired' || parsed.code === undefined)
      ) {
        token = await this.session.forceRefresh();
        continue;
      }
      if (response.status === 401 && this.session.source === 'pat') {
        throw authError(
          parsed.code ?? 'unauthorized',
          'The personal access token was rejected by the server.',
          'Check AIBRAIN_TOKEN: it must be a valid, unexpired workspace PAT (aib_pat_...).',
        );
      }
      throw mapServerError(parsed);
    }
  }

  private async send(
    path: string,
    input: unknown,
    token: string,
    opts: CallOptions,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': `aibrain-cli/${this.ctx.version}`,
    };
    if (opts.idempotencyKey) {
      headers['idempotency-key'] = opts.idempotencyKey;
    }
    try {
      return await this.ctx.fetch(`${this.session.apiUrl}/v1${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(input ?? {}),
      });
    } catch (error) {
      throw new CliError(
        ExitCode.error,
        'network_error',
        `Could not reach ${this.session.apiUrl}: ${(error as Error).message}`,
        {
          hint: 'Check --api-url / AIBRAIN_API_URL and your network connection.',
        },
      );
    }
  }
}
