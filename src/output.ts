import {
  type CliError,
  type CliStatus,
  ExitCode,
  type ExitCodeValue,
  STATUS_FOR_EXIT,
} from './errors.ts';

export const SCHEMA_VERSION = 1 as const;

export type ApprovalRef = {
  approvalId: string;
  /** Link a human opens to decide. `null` when the server did not return one. */
  reviewUrl: string | null;
};

/**
 * Stable `--json` envelope. Every command prints exactly one of these (success and pending on
 * stdout, errors on stderr). `schemaVersion` bumps only on breaking changes.
 */
export type Envelope = {
  schemaVersion: typeof SCHEMA_VERSION;
  ok: boolean;
  command: string;
  status: CliStatus;
  exitCode: ExitCodeValue;
  workspaceId?: string;
  operationId?: string;
  approval?: ApprovalRef;
  data?: unknown;
  error?: {
    code: string;
    message: string;
    hint?: string;
    traceId?: string;
    details?: Record<string, unknown>;
  };
};

export type CommandResult = {
  data: unknown;
  workspaceId?: string | undefined;
  operationId?: string | undefined;
  /** Set when the server parked the change for human approval; makes the exit code 5. */
  approval?: ApprovalRef | undefined;
  /** Human rendering for non-`--json` mode; falls back to pretty JSON. */
  text?: string | undefined;
};

export function successEnvelope(command: string, result: CommandResult): Envelope {
  const exitCode = result.approval ? ExitCode.pendingApproval : ExitCode.ok;
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: exitCode === ExitCode.ok,
    command,
    status: STATUS_FOR_EXIT[exitCode],
    exitCode,
    ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
    ...(result.operationId ? { operationId: result.operationId } : {}),
    ...(result.approval ? { approval: result.approval } : {}),
    data: result.data,
  };
}

export function errorEnvelope(command: string, error: CliError): Envelope {
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: false,
    command,
    status: STATUS_FOR_EXIT[error.exitCode],
    exitCode: error.exitCode,
    error: {
      code: error.code,
      message: error.message,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.traceId ? { traceId: error.traceId } : {}),
      ...(error.details ? { details: error.details } : {}),
    },
  };
}

export function renderJson(envelope: Envelope): string {
  return `${JSON.stringify(envelope)}\n`;
}

export function renderHumanSuccess(result: CommandResult): string {
  const lines: string[] = [];
  lines.push(result.text ?? JSON.stringify(result.data, null, 2));
  if (result.approval) {
    lines.push('');
    lines.push('Pending approval: the change was proposed and has NOT been applied.');
    lines.push(`  approvalId: ${result.approval.approvalId}`);
    lines.push(`  reviewUrl:  ${result.approval.reviewUrl ?? '(not provided by the server)'}`);
    lines.push(
      `  A human must decide it in the AI Brain approvals inbox. Check: aibrain approvals status ${result.approval.approvalId}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function renderHumanError(error: CliError): string {
  const lines = [`aibrain: ${error.message}`];
  if (error.hint) {
    lines.push(`  hint: ${error.hint}`);
  }
  if (error.traceId) {
    lines.push(`  trace: ${error.traceId}`);
  }
  lines.push(`  (${error.code}, exit ${error.exitCode})`);
  return `${lines.join('\n')}\n`;
}

/**
 * Finds a "parked for human approval" signal in a server result. Accepts the D297 external shape
 * (`{ status: "pending_approval", approvalId, reviewUrl }`) and the in-repo receipts that already
 * carry a human request id (`wikiProposal.humanRequestId`, `humanRequestId` on proposal results).
 */
export function detectPendingApproval(data: unknown): ApprovalRef | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const record = data as Record<string, unknown>;
  const str = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;
  const reviewUrl = str(record.reviewUrl) ?? null;

  const status = record.status ?? record.effect;
  if (status === 'pending_approval' || status === 'pending') {
    const id = str(record.approvalId) ?? str(record.requestId) ?? str(record.humanRequestId);
    if (id) {
      return { approvalId: id, reviewUrl };
    }
  }
  const direct = str(record.approvalId);
  if (direct) {
    return { approvalId: direct, reviewUrl };
  }
  const proposal = record.wikiProposal;
  if (proposal && typeof proposal === 'object') {
    const nested = proposal as Record<string, unknown>;
    const id = str(nested.humanRequestId);
    if (id && nested.status !== 'applied') {
      return { approvalId: id, reviewUrl: str(nested.reviewUrl) ?? reviewUrl };
    }
  }
  if (record.status === 'proposed') {
    const id = str(record.humanRequestId);
    if (id) {
      return { approvalId: id, reviewUrl };
    }
  }
  return undefined;
}
